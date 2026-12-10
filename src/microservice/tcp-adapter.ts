import { MicroserviceAdapter, MessageConnection, MicroserviceNoReply } from './adapter.js';
import { NdjsonLineFramer, TCP_MAX_LINE_BYTES } from './ndjson-framer.js';
import { normalizeHostList, listenNodeServer } from '../adapters/adapter.js';
import { httpStatusFromError } from '../errors.js';
import { clientErrorBody } from '../helpers/error-response.js';
import net from 'node:net';

export { TCP_MAX_LINE_BYTES };

/** Configuration options for {@link TcpMessageAdapter}. */
export interface TcpMessageAdapterOptions
{
    /** TCP port to listen on (`0` requests an ephemeral OS-assigned port). */
    port                    : number
    /** Interface(s) to bind. Omitted binds loopback (`127.0.0.1` and `::1`); `[]` binds wildcard. */
    host?                   : string | string[]
    /** Expose raw 5xx error messages in error reply envelopes. Defaults to `false`. */
    exposeErrors?           : boolean
    /** Maximum concurrent in-flight messages per TCP socket before pausing reads. Defaults to `128`. */
    maxConcurrentPerSocket? : number
    /** Idle socket timeout in milliseconds (`0` or `false` disables). Defaults to `300_000`. */
    idleTimeout?            : number | false
    /** Maximum concurrent client sockets across all listeners (`0` or omitted = unlimited). */
    maxConnections?         : number
}

const DEFAULT_LOOPBACK_HOSTS = [ '127.0.0.1', '::1' ];
const DEFAULT_MAX_CONCURRENT_PER_SOCKET = 128;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

/**
 * Newline-delimited JSON (NDJSON) TCP transport implementing {@link MicroserviceAdapter}
 * with per-socket concurrency backpressure, line-size caps, idle timeouts, and graceful drain.
 */
export class TcpMessageAdapter implements MicroserviceAdapter 
{
    private servers                : net.Server[] = [];
    private closingServers         : Promise<void>[] = [];
    private connections            = new Set<net.Socket>();
    private activeHandlers         = 0;
    private drainWaiters           : Array<() => void> = [];
    private readonly port          : number;
    private readonly host?         : string | string[];
    private exposeErrors           : boolean;
    private maxConcurrentPerSocket : number;
    private idleTimeout            : number;
    private maxConnections         : number;

    constructor(
        portOrOptions : number | TcpMessageAdapterOptions,
        host?         : string | string[],
        options?      : Omit<TcpMessageAdapterOptions, 'port' | 'host'>
    )
    {
        if( typeof portOrOptions === 'object' && portOrOptions !== null )
        {
            this.port = portOrOptions.port;
            this.host = portOrOptions.host;
            this.exposeErrors = Boolean( portOrOptions.exposeErrors );
            this.maxConcurrentPerSocket = Math.max( 1, portOrOptions.maxConcurrentPerSocket ?? DEFAULT_MAX_CONCURRENT_PER_SOCKET );
            this.idleTimeout = portOrOptions.idleTimeout === false
                ? 0
                : ( portOrOptions.idleTimeout ?? DEFAULT_IDLE_TIMEOUT_MS );
            this.maxConnections = portOrOptions.maxConnections ?? 0;
        }
        else
        {
            this.port = portOrOptions;
            this.host = host;
            this.exposeErrors = Boolean( options?.exposeErrors );
            this.maxConcurrentPerSocket = Math.max( 1, options?.maxConcurrentPerSocket ?? DEFAULT_MAX_CONCURRENT_PER_SOCKET );
            this.idleTimeout = options?.idleTimeout === false
                ? 0
                : ( options?.idleTimeout ?? DEFAULT_IDLE_TIMEOUT_MS );
            this.maxConnections = options?.maxConnections ?? 0;
        }
    }

    /** Toggles whether raw 5xx error messages are included in TCP error replies. */
    public setExposeErrors( expose: boolean ): void
    {
        this.exposeErrors = expose;
    }

    /** Binds TCP listener(s) and dispatches incoming NDJSON envelopes to `handler`. */
    async listen( handler: ( pattern: string, payload: any, connection: MessageConnection ) => Promise<any> ): Promise<void> 
    {
        const createTcpServer = () => net.createServer(( socket ) => 
        {
            if( this.maxConnections > 0 && this.connections.size >= this.maxConnections )
            {
                socket.destroy();

                return;
            }

            this.connections.add( socket );

            if( this.idleTimeout > 0 )
            {
                socket.setTimeout( this.idleTimeout, () =>
                {
                    if( !socket.destroyed )
                    {
                        socket.destroy();
                    }
                });
            }

            const framer = new NdjsonLineFramer( TCP_MAX_LINE_BYTES );
            const pendingLines: string[] = [];
            let pendingHead = 0;
            let inFlight = 0;

            const handleLine = async ( line: string ): Promise<void> =>
            {
                let id: string | number | undefined;
                let hasId = false;
                let sentViaConnection = false;

                try 
                {
                    const envelope = JSON.parse( line );

                    if( !envelope || typeof envelope !== 'object' || Array.isArray( envelope ))
                    {
                        return;
                    }

                    const rawId = ( envelope as Record<string, unknown> ).id;

                    if( rawId !== undefined && rawId !== null && ( typeof rawId === 'string' || typeof rawId === 'number' ))
                    {
                        id = rawId;
                        hasId = true;
                    }

                    const { pattern, payload } = envelope as { pattern? : unknown, payload? : unknown };

                    if( typeof pattern !== 'string' || pattern.length === 0 ) 
                    {
                        if( hasId && socket.writable ) 
                        {
                            socket.write( JSON.stringify({ id, status : 'error', message : 'Missing pattern' }) + '\n' );
                        }

                        return;
                    }

                    const connection: MessageConnection = {
                        send : ( data: any ) => 
                        {
                            sentViaConnection = true;

                            if( socket.writable ) 
                            {
                                socket.write( JSON.stringify({ id, status : 'success', data }) + '\n' );
                            }
                        },
                        close : () => 
                        {
                            socket.end();
                        }
                    };

                    const result = await handler( pattern, payload, connection );

                    // EventPattern → MicroserviceNoReply; MessagePattern replies when id is present.
                    if( result !== MicroserviceNoReply && !sentViaConnection && hasId && socket.writable )
                    {
                        socket.write( JSON.stringify({ id, status : 'success', data : result }) + '\n' );
                    }
                }
                catch( err: any ) 
                {
                    if( !hasId ){ return }

                    try 
                    {
                        if( socket.writable )
                        {
                            if( err instanceof SyntaxError )
                            {
                                socket.write( JSON.stringify({ id, status : 'error', message : 'Malformed request' }) + '\n' );

                                return;
                            }

                            const status = httpStatusFromError( err );
                            const body = clientErrorBody( err, status, this.exposeErrors );
                            const message = typeof body.error === 'string'
                                ? body.error
                                : ( status >= 500 && !this.exposeErrors ? 'Internal server error' : ( err?.message || 'Malformed request' ));
                            const { success : _s, error : _e, ...extra } = body;
                            const replyEnvelope: Record<string, unknown> = { id, status : 'error', message };

                            if( Object.keys( extra ).length > 0 )
                            {
                                replyEnvelope.data = extra;
                            }

                            socket.write( JSON.stringify( replyEnvelope ) + '\n' );
                        }
                    }
                    catch
                    {
                        // ignore write failures on a broken socket
                    }
                }
            };

            const pumpQueue = () =>
            {
                while( !socket.destroyed && inFlight < this.maxConcurrentPerSocket && pendingHead < pendingLines.length )
                {
                    const line = pendingLines[pendingHead++];

                    if( pendingHead >= pendingLines.length )
                    {
                        pendingLines.length = 0;
                        pendingHead = 0;
                    }
                    else if( pendingHead > 64 && pendingHead * 2 >= pendingLines.length )
                    {
                        pendingLines.splice( 0, pendingHead );
                        pendingHead = 0;
                    }

                    inFlight++;
                    this.activeHandlers++;

                    void handleLine( line ).finally(() =>
                    {
                        inFlight--;
                        this.activeHandlers--;

                        pumpQueue();

                        if(
                            inFlight < this.maxConcurrentPerSocket
                            && pendingHead >= pendingLines.length
                            && !socket.destroyed
                        )
                        {
                            socket.resume();
                        }

                        if( this.activeHandlers === 0 && this.drainWaiters.length > 0 )
                        {
                            const waiters = this.drainWaiters.splice( 0 );

                            for( const wake of waiters )
                            {
                                wake();
                            }
                        }
                    });
                }

                if( !socket.destroyed && ( inFlight >= this.maxConcurrentPerSocket || pendingHead < pendingLines.length ))
                {
                    socket.pause();
                }
            };

            socket.on( 'data', ( chunk ) => 
            {
                const { lines, oversized } = framer.push( chunk );

                if( oversized )
                {
                    pendingLines.length = 0;
                    pendingHead = 0;
                    socket.destroy();

                    return;
                }

                if( lines.length > 0 )
                {
                    for( let i = 0; i < lines.length; i++ )
                    {
                        pendingLines.push( lines[i]);
                    }

                    pumpQueue();
                }
            });

            socket.on( 'close', () => 
            {
                pendingLines.length = 0;
                pendingHead = 0;
                this.connections.delete( socket );
            });

            socket.on( 'error', () => 
            {
                pendingLines.length = 0;
                pendingHead = 0;
                this.connections.delete( socket );
            });
        });

        this.servers = [];
        this.closingServers = [];

        if( this.host === undefined )
        {
            let lastErr: unknown;

            for( const h of DEFAULT_LOOPBACK_HOSTS )
            {
                const server = createTcpServer();

                try
                {
                    await listenNodeServer( server, this.port, h );
                    this.servers.push( server );
                }
                catch( err: any )
                {
                    lastErr = err;
                    const code = err?.code;

                    if( code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT' )
                    {
                        await Promise.all(
                            this.servers.map( s => new Promise<void>( r => s.close(() => r())))
                        );
                        this.servers = [];

                        throw err;
                    }
                }
            }

            if( this.servers.length === 0 )
            {
                throw lastErr ?? new Error( 'Failed to bind loopback interface' );
            }

            return;
        }

        const hosts = normalizeHostList( this.host );

        if( hosts.length === 0 )
        {
            const server = createTcpServer();
            this.servers = [server];

            return listenNodeServer( server, this.port );
        }

        for( const h of hosts )
        {
            const server = createTcpServer();

            try
            {
                await listenNodeServer( server, this.port, h );
                this.servers.push( server );
            }
            catch( err )
            {
                await Promise.all(
                    this.servers.map( s => new Promise<void>( r => s.close(() => r())))
                );
                this.servers = [];

                throw err;
            }
        }
    }

    /** Stops accepting new TCP connections while keeping existing sockets open for draining. */
    async stopAccepting(): Promise<void>
    {
        if( this.servers.length === 0 ){ return }

        const targets = this.servers;
        this.servers = [];
        this.closingServers = targets.map(
            srv => new Promise<void>( resolve => srv.close(() => resolve()))
        );
    }

    /** Waits for in-flight message handlers to complete, up to `timeoutMs`. */
    async drain( timeoutMs = 10000 ): Promise<void>
    {
        if( this.activeHandlers <= 0 ){ return }

        await new Promise<void>(( resolve ) =>
        {
            const timer = setTimeout( resolve, timeoutMs );
            timer.unref?.();
            this.drainWaiters.push(() =>
            {
                clearTimeout( timer );
                resolve();
            });
        });
    }

    /** Gracefully ends (or force-destroys after a short timeout) all client sockets and closes listeners. */
    async close(): Promise<void> 
    {
        const sockets = Array.from( this.connections );
        this.connections.clear();

        await Promise.all( sockets.map( socket => new Promise<void>(( resolve ) =>
        {
            if( socket.destroyed )
            {
                resolve();

                return;
            }

            const timer = setTimeout(() =>
            {
                if( !socket.destroyed )
                {
                    socket.destroy();
                }

                resolve();
            }, 50 );
            timer.unref?.();

            socket.once( 'close', () =>
            {
                clearTimeout( timer );
                resolve();
            });

            if( socket.writable )
            {
                socket.end();
            }
            else
            {
                socket.destroy();
            }
        })));

        const targets = this.servers;
        const pendingCloses = this.closingServers;
        this.servers = [];
        this.closingServers = [];

        await Promise.all([
            ...pendingCloses,
            ...targets.map( srv => new Promise<void>( resolve => srv.close(() => resolve())))
        ]);
    }
}
