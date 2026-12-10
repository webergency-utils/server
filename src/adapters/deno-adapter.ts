import { ServerAdapter, TlsOptions, NodeHttpOptions, normalizeHostList } from './adapter.js';
import { EventEmitter } from 'node:events';
import { needsNodeTlsCompat, tlsMaterialToString, attachClientCert } from '../helpers/peer-cert.js';
import { NodeTlsCompat } from './node-tls-compat.js';
import { WsHeartbeat, WsHeartbeatOptions } from './ws-heartbeat.js';
import { upgradeQuery, isWsPayloadTooLarge, DEFAULT_MAX_WS_PAYLOAD, truncateWsReason } from './ws-upgrade.js';

const MAX_BUFFERED_WS_MESSAGES = 32;

export class DenoAdapter implements ServerAdapter
{
    private servers          : any[] = [];
    private abortController? : AbortController;
    private wsConnections    = new Set<DenoServerWebSocket>();
    private readonly nodeTls = new NodeTlsCompat();

    async listen(
        port: number,
        handler: ( request: Request ) => Promise<Response>,
        tls?: TlsOptions,
        http?: NodeHttpOptions,
        host?: string | string[]
    ): Promise<void>
    {
        // Native Deno.serve supports cert/key TLS, but not requestCert/SNI/@Peer.
        // mTLS and SNI callbacks use Node's https adapter under Deno.
        if( needsNodeTlsCompat( tls ))
        {
            await this.nodeTls.listen( port, handler, tls, http, host );
            this.servers = this.nodeTls.server ? [this.nodeTls.server] : [];

            return;
        }

        this.abortController = new AbortController();
        const options: any = {
            port,
            signal : this.abortController.signal
        };

        if( tls )
        {
            const cert = tlsMaterialToString( tls.cert as any );
            const key = tlsMaterialToString( tls.key as any );

            if( !cert || !key )
            {
                throw new Error( 'Deno TLS requires both tls.cert and tls.key PEM material' );
            }

            options.cert = cert;
            options.key = key;
        }

        const serveHandler = ( req: Request, info: any ) =>
        {
            // Deno.serve aborts `req.signal` on successful responses (200 SSE / 101 WS) by default
            // and logs a deprecation warning when `req.signal` is read without --unstable-no-legacy-abort.
            ( req as any ).__ignoreReqSignal = true;

            if( info?.remoteAddr?.hostname )
            {
                ( req as any ).remoteAddress = info.remoteAddr.hostname;
            }

            // Best-effort if a future Deno ConnInfo exposes peer certificates.
            if( info?.peerCertificate || info?.tls?.peerCertificate )
            {
                attachClientCert( req, info.peerCertificate || info.tls.peerCertificate );
            }

            return handler( req );
        };

        const hosts = normalizeHostList( host );
        this.servers = [];

        if( hosts.length === 0 )
        {
            this.servers = [( globalThis as any ).Deno.serve( options, serveHandler )];

            return;
        }

        for( const h of hosts )
        {
            try
            {
                const srv = ( globalThis as any ).Deno.serve({ ...options, hostname : h }, serveHandler );
                this.servers.push( srv );
            }
            catch( err )
            {
                this.abortController.abort();
                await Promise.all(
                    this.servers.map( async ( s ) =>
                    {
                        if( typeof s?.shutdown === 'function' ){ await s.shutdown() }

                        await s?.finished;
                    })
                );
                this.servers = [];

                throw err;
            }
        }
    }

    async upgrade( request: Request, metadata: any, params: any ): Promise<Response>
    {
        if( this.nodeTls.active )
        {
            return this.nodeTls.upgrade( request, metadata, params );
        }

        // Import before upgrade so we can attach `open` without missing a sync readyState change.
        const { RequestProcessor } = await import( '../core/request-processor.js' );
        const query = upgradeQuery( request );
        const { socket, response } = ( globalThis as any ).Deno.upgradeWebSocket( request );
        const connection = new DenoServerWebSocket( socket, request.headers, params, query, metadata.meta?.wsOptions );
        this.wsConnections.add( connection );
        connection.on( 'close', () =>
        {
            this.wsConnections.delete( connection );
        });

        const start = () =>
        {
            RequestProcessor.runWs( metadata, connection, request as any );
        };

        // Deno WebSockets cannot send until `open` (unlike Node/Bun upgrade paths).
        if( socket.readyState === 1 )
        {
            start();
        }
        else
        {
            let started = false;
            socket.addEventListener( 'open', () =>
            {
                started = true;
                start();
            }, { once : true });

            const cleanupIfAborted = () =>
            {
                const handedOffCtx = ( request as any ).__wsRequestContext;

                if( !started && handedOffCtx )
                {
                    delete ( request as any ).__wsRequestContext;
                    void RequestProcessor.cleanupRequestContext( handedOffCtx );
                }
            };

            socket.addEventListener( 'close', cleanupIfAborted, { once : true });
            socket.addEventListener( 'error', cleanupIfAborted, { once : true });
        }

        return response;
    }

    async close(): Promise<void>
    {
        if( this.nodeTls.active )
        {
            await this.nodeTls.close();

            return;
        }

        if( this.abortController )
        {
            this.abortController.abort();
        }

        await Promise.all(
            this.servers.map( async ( srv ) =>
            {
                if( typeof srv?.shutdown === 'function' )
                {
                    await srv.shutdown();
                }
            })
        );
    }

    closeAllConnections(): void
    {
        if( this.nodeTls.hasClosingConnections )
        {
            this.nodeTls.closeAllConnections();

            return;
        }

        for( const ws of [ ...this.wsConnections ])
        {
            ws.close( 1001, 'Going Away' );
        }
        this.wsConnections.clear();
    }
}

class DenoServerWebSocket
{
    private emitter            : any;
    private readonly heartbeat : WsHeartbeat;
    private isOpen             = false;
    private closed             = false;
    private pending            : any[] = [];
    private bufferedMessages   : any[] = [];
    private setupComplete      = false;

    constructor(
        private socket: any,
        public headers: Headers,
        public params: Record<string, string>,
        public query: Record<string, string>,
        private wsOptions?: WsHeartbeatOptions & { maxPayload? : number }
    )
    {
        this.emitter = new EventEmitter();

        try
        {
            if( 'binaryType' in this.socket )
            {
                this.socket.binaryType = 'arraybuffer';
            }
        }
        catch
        {
            // ignore mock sockets with read-only binaryType
        }

        this.heartbeat = new WsHeartbeat({
            // Deno's WebSocket has no ping(); reporting that keeps the socket alive.
            ping  : () => typeof this.socket.ping === 'function' ? void this.socket.ping() : false,
            close : ( code, reason ) => this.close( code, reason )
        }, this.wsOptions );

        if( this.socket.readyState === 1 )
        {
            this.isOpen = true;
            this.heartbeat.start();
        }
        else
        {
            this.socket.addEventListener( 'open', () =>
            {
                if( this.closed ){ return }

                this.isOpen = true;
                this.flushPending();
                this.heartbeat.start();
            }, { once : true });
        }

        this.socket.addEventListener( 'message', ( e: any ) =>
        {
            if( this.closed ){ return }

            const maxPayload = this.wsOptions?.maxPayload ?? DEFAULT_MAX_WS_PAYLOAD;

            if( isWsPayloadTooLarge( e.data, maxPayload ))
            {
                this.close( 1009, 'Message Too Big' );

                return;
            }

            if( !this.setupComplete && this.emitter.listenerCount( 'message' ) === 0 )
            {
                if( this.bufferedMessages.length < MAX_BUFFERED_WS_MESSAGES )
                {
                    this.bufferedMessages.push( e.data );
                }

                return;
            }

            this.emitter.emit( 'message', e.data );
        });
        this.socket.addEventListener( 'close', ( e: any ) =>
        {
            this.closed = true;
            this.isOpen = false;
            this.pending = [];
            this.bufferedMessages = [];
            this.heartbeat.stop();
            this.emitter.emit( 'close', e.code, e.reason );
        });
        this.socket.addEventListener( 'error', ( e: any ) =>
        {
            this.closed = true;
            this.isOpen = false;
            this.pending = [];
            this.bufferedMessages = [];
            this.heartbeat.stop();

            if( this.emitter.listenerCount( 'error' ) > 0 )
            {
                this.emitter.emit( 'error', e.error );
            }
        });

        this.socket.addEventListener( 'pong', () => this.heartbeat.pong());
    }

    public flushBufferedMessages(): void
    {
        this.setupComplete = true;

        if( this.closed || this.bufferedMessages.length === 0 )
        {
            this.bufferedMessages = [];

            return;
        }

        const queued = this.bufferedMessages.splice( 0 );

        if( this.emitter.listenerCount( 'message' ) === 0 )
        {
            return;
        }

        for( const msg of queued )
        {
            if( this.closed ){ break }

            this.emitter.emit( 'message', msg );
        }
    }

    private flushPending()
    {
        for( const data of this.pending )
        {
            this.socket.send( data );
        }
        this.pending = [];
    }

    send( data: any )
    {
        if( this.closed ){ return }

        if( !this.isOpen )
        {
            this.pending.push( data );

            return;
        }

        this.socket.send( data );
    }

    close( code?: number, reason?: string )
    {
        this.closed = true;
        this.isOpen = false;
        this.heartbeat.stop();
        this.pending = [];
        this.bufferedMessages = [];
        this.socket.close( code, reason !== undefined ? truncateWsReason( reason ) : undefined );
    }

    on( event: string, cb: Function )
    {
        this.emitter.on( event, cb as any );

        if( event === 'message' && this.bufferedMessages.length > 0 && !this.setupComplete )
        {
            queueMicrotask(() => this.flushBufferedMessages());
        }
    }

    off( event: string, cb: Function )
    {
        this.emitter.off( event, cb as any );
    }
}
