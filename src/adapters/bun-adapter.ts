import { ServerAdapter, TlsOptions, NodeHttpOptions, normalizeHostList } from './adapter.js';
import { EventEmitter } from 'node:events';
import { needsNodeTlsCompat, attachBunClientCert } from '../helpers/peer-cert.js';
import { NodeTlsCompat } from './node-tls-compat.js';
import { WsHeartbeat, WsHeartbeatOptions } from './ws-heartbeat.js';
import { upgradeQuery, isWsPayloadTooLarge, DEFAULT_MAX_WS_PAYLOAD, truncateWsReason } from './ws-upgrade.js';
import { resolveBodyLimit } from '../helpers/request-reader.js';
import { resolveMultipartTotalLimit } from '../helpers/file-upload.js';
import { getModuleMeta } from '../core/symbols.js';

const MAX_BUFFERED_WS_MESSAGES = 32;

function resolveEndpointModuleFiles( ep: any, registry?: any ): any
{
    if( ep?.files && typeof ep.files === 'object' )
    {
        return ep.files;
    }

    if( registry && ep?.controller )
    {
        const modInstance = registry.getControllerModule?.( ep.controller );
        const modClass = modInstance?.moduleClass ?? modInstance?.constructor;
        const modFiles = modClass ? getModuleMeta( modClass )?.files : undefined;

        if( modFiles && typeof modFiles === 'object' )
        {
            return modFiles;
        }
    }

    return undefined;
}

function endpointUsesFiles( ep: any, moduleFiles?: any ): boolean
{
    if( moduleFiles && typeof moduleFiles === 'object' )
    {
        return true;
    }

    return Array.isArray( ep?.params ) && ep.params.some(( p: any ) => p?.source === 'File' || p?.source === 'Files' || p?.source === 'Body' );
}

function resolveEndpointsMaxBodySize( endpoints: any[], registry?: any ): number
{
    let maxBytes = endpoints.length === 0 ? ( resolveBodyLimit( undefined ).limit ?? Number.MAX_SAFE_INTEGER ) : 0;

    for( const ep of endpoints )
    {
        const bodyLimit = resolveBodyLimit( ep?.security ).limit;

        if( bodyLimit === undefined )
        {
            return Number.MAX_SAFE_INTEGER;
        }

        if( bodyLimit > maxBytes )
        {
            maxBytes = bodyLimit;
        }

        const effectiveFiles = resolveEndpointModuleFiles( ep, registry );

        if( endpointUsesFiles( ep, effectiveFiles ))
        {
            const fileLimit = resolveMultipartTotalLimit( ep?.security, effectiveFiles );

            if( fileLimit === undefined )
            {
                return Number.MAX_SAFE_INTEGER;
            }

            if( fileLimit > maxBytes )
            {
                maxBytes = fileLimit;
            }
        }
    }

    return maxBytes;
}

function resolveWsMaxPayloadLength( endpoints: any[]): number
{
    let maxPayload = 0;

    for( const ep of endpoints )
    {
        if( ep?.httpMethod !== 'WS' ){ continue }

        const configured = ep?.meta?.wsOptions?.maxPayload ?? DEFAULT_MAX_WS_PAYLOAD;

        if( configured > maxPayload )
        {
            maxPayload = configured;
        }
    }

    return maxPayload > 0 ? maxPayload : DEFAULT_MAX_WS_PAYLOAD;
}

export class BunAdapter implements ServerAdapter
{
    private servers : any[] = [];
    private readonly nodeTls = new NodeTlsCompat();

    async listen(
        port: number,
        handler: ( request: Request ) => Promise<Response>,
        tls?: TlsOptions,
        http?: NodeHttpOptions,
        host?: string | string[]
    ): Promise<void>
    {
        // Bun.serve TLS works for cert/key, but peer certificates for @Peer are unreliable.
        // mTLS (requestCert) and SNI callbacks use Node's https adapter under Bun.
        if( needsNodeTlsCompat( tls ))
        {
            await this.nodeTls.listen( port, handler, tls, http, host );
            this.servers = this.nodeTls.server ? [this.nodeTls.server] : [];

            return;
        }

        const { getRegistry } = await import( '../core/registry.js' );
        const registry = getRegistry();
        const endpoints = registry.getEndpoints();
        const hasWs = endpoints.some(( ep: any ) => ep.httpMethod === 'WS' );

        const serveOptions: any = {
            port,
            maxRequestBodySize : http?.maxRequestBodySize ?? resolveEndpointsMaxBodySize( endpoints, registry )
        };

        if( tls )
        {
            serveOptions.tls = {
                key        : tls.key as any,
                cert       : tls.cert as any,
                ca         : tls.ca as any,
                ciphers    : tls.ciphers,
                minVersion : tls.minVersion,
                maxVersion : tls.maxVersion
            };
        }

        const wrapFetch = ( req: Request, server: any ) =>
        {
            ( req as any ).bunServer = server;

            if( server && typeof server.requestIP === 'function' )
            {
                try
                {
                    const info = server.requestIP( req );

                    if( info?.address )
                    {
                        ( req as any ).remoteAddress = info.address;
                    }
                }
                catch
                {
                    // ignore missing IP APIs
                }
            }

            attachBunClientCert( req, server );

            return handler( req );
        };

        if( hasWs )
        {
            const { RequestProcessor } = await import( '../core/request-processor.js' );
            serveOptions.fetch = wrapFetch;
            serveOptions.websocket = {
                maxPayloadLength : resolveWsMaxPayloadLength( endpoints ),
                open( ws: any )
                {
                    const { metadata, params, query, headers, request } = ws.data;
                    const connection = new BunServerWebSocket( ws, headers, params, query, metadata.meta?.wsOptions );
                    ws.data.connection = connection;
                    RequestProcessor.runWs( metadata, connection, request );
                },
                message( ws: any, msg: any )
                {
                    const maxPayload = ws.data.metadata.meta?.wsOptions?.maxPayload ?? DEFAULT_MAX_WS_PAYLOAD;

                    if( isWsPayloadTooLarge( msg, maxPayload ))
                    {
                        ws.close( 1009, 'Message Too Big' );

                        return;
                    }

                    if( ws.data.connection )
                    {
                        ws.data.connection.handleMessage( msg );
                    }
                    else
                    {
                        ws.data.emitter.emit( 'message', msg );
                    }
                },
                pong( ws: any )
                {
                    ws.data.emitter.emit( 'pong' );
                },
                close( ws: any, code: number, reason: string )
                {
                    ws.data.emitter.emit( 'close', code, reason );
                },
                error( ws: any, err: any )
                {
                    if( ws.data.emitter.listenerCount( 'error' ) > 0 )
                    {
                        ws.data.emitter.emit( 'error', err );
                    }
                }
            };
        }
        else
        {
            serveOptions.fetch = wrapFetch;
        }

        const hosts = normalizeHostList( host );
        this.servers = [];

        if( hosts.length === 0 )
        {
            this.servers = [( globalThis as any ).Bun.serve( serveOptions )];

            return;
        }

        for( const h of hosts )
        {
            try
            {
                const srv = ( globalThis as any ).Bun.serve({ ...serveOptions, hostname : h });
                this.servers.push( srv );
            }
            catch( err )
            {
                for( const s of this.servers )
                {
                    if( s && typeof s.stop === 'function' ){ s.stop( true ) }
                }
                this.servers = [];

                throw err;
            }
        }
    }

    upgrade( request: Request, metadata: any, params: any ): Response | Promise<Response>
    {
        if( this.nodeTls.active )
        {
            return this.nodeTls.upgrade( request, metadata, params );
        }

        const bunServer = ( request as any ).bunServer;
        const query = upgradeQuery( request );
        const emitter = new EventEmitter();

        const success = bunServer.upgrade( request, {
            data : {
                metadata,
                params,
                query,
                headers : request.headers,
                request,
                emitter
            }
        });

        if( success )
        {
            return new Response( null, { status : 200 });
        }

        return new Response( 'WebSocket upgrade failed', { status : 400 });
    }

    async close(): Promise<void>
    {
        if( this.nodeTls.active )
        {
            await this.nodeTls.close();

            return;
        }

        for( const srv of this.servers )
        {
            if( srv && typeof srv.stop === 'function' )
            {
                srv.stop();
            }
        }
    }

    closeAllConnections(): void
    {
        if( this.nodeTls.hasClosingConnections )
        {
            this.nodeTls.closeAllConnections();

            return;
        }

        for( const srv of this.servers )
        {
            if( srv && typeof srv.stop === 'function' )
            {
                srv.stop( true );
            }
        }
    }
}

class BunServerWebSocket
{
    private readonly heartbeat : WsHeartbeat;
    private bufferedMessages   : any[] = [];
    private setupComplete      = false;
    private closed             = false;

    constructor(
        private ws: any,
        public headers: Headers,
        public params: Record<string, string>,
        public query: Record<string, string>,
        wsOptions?: WsHeartbeatOptions & { maxPayload? : number }
    )
    {
        this.heartbeat = new WsHeartbeat({
            ping  : () => { this.ws.ping() },
            close : ( code, reason ) => this.close( code, reason )
        }, wsOptions );
        this.heartbeat.start();

        this.ws.data.emitter.on( 'pong', () => this.heartbeat.pong());
        this.ws.data.emitter.on( 'close', () =>
        {
            this.closed = true;
            this.bufferedMessages = [];
            this.heartbeat.stop();
        });
        this.ws.data.emitter.on( 'error', () =>
        {
            this.heartbeat.stop();
        });
    }

    public handleMessage( msg: any ): void
    {
        if( this.closed ){ return }

        if( !this.setupComplete && this.ws.data.emitter.listenerCount( 'message' ) === 0 )
        {
            if( this.bufferedMessages.length < MAX_BUFFERED_WS_MESSAGES )
            {
                this.bufferedMessages.push( msg );
            }

            return;
        }

        this.ws.data.emitter.emit( 'message', msg );
    }

    public flushBufferedMessages(): void
    {
        this.setupComplete = true;

        if( this.closed || this.bufferedMessages.length === 0 )
        {
            this.bufferedMessages = [];

            return;
        }

        const pending = this.bufferedMessages.splice( 0 );

        if( this.ws.data.emitter.listenerCount( 'message' ) === 0 )
        {
            return;
        }

        for( const msg of pending )
        {
            if( this.closed ){ break }

            this.ws.data.emitter.emit( 'message', msg );
        }
    }

    send( data: any )
    {
        if( this.closed ){ return }

        this.ws.send( data );
    }

    close( code?: number, reason?: string )
    {
        this.closed = true;
        this.bufferedMessages = [];
        this.heartbeat.stop();
        this.ws.close( code, reason !== undefined ? truncateWsReason( reason ) : undefined );
    }

    on( event: string, cb: Function )
    {
        this.ws.data.emitter.on( event, cb as any );

        if( event === 'message' && this.bufferedMessages.length > 0 && !this.setupComplete )
        {
            queueMicrotask(() => this.flushBufferedMessages());
        }
    }

    off( event: string, cb: Function )
    {
        this.ws.data.emitter.off( event, cb as any );
    }
}
