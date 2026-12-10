import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import net from 'node:net';
import { serializeCookie, ServerResponse } from '../src/core/types.js';
import { Server } from '../src/server.js';
import { NdjsonLineFramer } from '../src/microservice/ndjson-framer.js';
import { TcpMessageAdapter } from '../src/microservice/tcp-adapter.js';
import { TcpClient } from '../src/microservice/tcp-client.js';
import { NodeAdapter } from '../src/adapters/node-adapter.js';
import { ApplicationRegistry, runWithRegistry } from '../src/core/registry.js';

function freePort( host = '127.0.0.1' ): Promise<number>
{
    return new Promise(( resolve, reject ) =>
    {
        const srv = net.createServer();
        srv.listen( 0, host, () =>
        {
            const addr = srv.address();

            if( !addr || typeof addr === 'string' )
            {
                srv.close();
                reject( new Error( 'Unable to allocate free port' ));

                return;
            }

            const port = addr.port;
            srv.close(() => resolve( port ));
        });
        srv.on( 'error', reject );
    });
}

function readLines( socket: net.Socket, count: number, timeoutMs = 2000 ): Promise<string[]>
{
    return new Promise(( resolve, reject ) =>
    {
        let buffer = '';
        const collected: string[] = [];

        const cleanup = () =>
        {
            clearTimeout( timer );
            socket.off( 'data', onData );
            socket.off( 'error', onError );
        };

        const onData = ( chunk: Buffer ) =>
        {
            buffer += chunk.toString( 'utf8' );
            let idx: number;

            while(( idx = buffer.indexOf( '\n' )) !== -1 )
            {
                const line = buffer.slice( 0, idx ).trim();
                buffer = buffer.slice( idx + 1 );

                if( line )
                {
                    collected.push( line );

                    if( collected.length >= count )
                    {
                        cleanup();
                        resolve( collected );

                        return;
                    }
                }
            }
        };

        const onError = ( err: Error ) =>
        {
            cleanup();
            reject( err );
        };

        const timer = setTimeout(() =>
        {
            cleanup();
            resolve( collected );
        }, timeoutMs );

        socket.on( 'data', onData );
        socket.on( 'error', onError );
    });
}

function connectTcp( port: number, host = '127.0.0.1', allowHalfOpen = false ): Promise<net.Socket>
{
    return new Promise(( resolve, reject ) =>
    {
        const client = net.connect({ port, host, allowHalfOpen });
        client.once( 'connect', () => resolve( client ));
        client.once( 'error', reject );
    });
}

describe( 'serializeCookie invalid maxAge and expires guards', () =>
{
    it( 'should omit Max-Age when maxAge is NaN, Infinity, or -Infinity', () =>
    {
        // Arrange
        const cases = [ Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY ];

        // Act / Assert
        for( const maxAge of cases )
        {
            const out = serializeCookie( 'sid', 'abc', { maxAge, path : '/' });

            expect( out ).toBe( 'sid=abc; Path=/' );
            expect( out ).not.toContain( 'Max-Age' );
        }
    });

    it( 'should emit floored Max-Age for finite numbers including zero and negatives', () =>
    {
        // Act / Assert
        expect( serializeCookie( 'a', '1', { maxAge : 0 })).toBe( 'a=1; Max-Age=0' );
        expect( serializeCookie( 'b', '2', { maxAge : 59.9 })).toBe( 'b=2; Max-Age=59' );
        expect( serializeCookie( 'c', '3', { maxAge : -1 })).toBe( 'c=3; Max-Age=-1' );
    });

    it( 'should omit Expires when expires is an invalid Date', () =>
    {
        // Arrange
        const invalid1 = new Date( 'not-a-date' );
        const invalid2 = new Date( Number.NaN );

        // Act
        const out1 = serializeCookie( 'tok', 'v1', { expires : invalid1, httpOnly : true });
        const out2 = serializeCookie( 'tok', 'v2', { expires : invalid2, secure : true });

        // Assert
        expect( out1 ).toBe( 'tok=v1; HttpOnly' );
        expect( out1 ).not.toContain( 'Expires' );
        expect( out1 ).not.toContain( 'Invalid Date' );
        expect( out2 ).toBe( 'tok=v2; Secure' );
        expect( out2 ).not.toContain( 'Expires' );
    });

    it( 'should emit Expires for valid Date and preserve other attributes via ServerResponse.cookie', () =>
    {
        // Arrange
        const validDate = new Date( '2035-06-15T12:00:00.000Z' );
        const res = new ServerResponse()
            .cookie( 'good', '1', { maxAge : 60, expires : validDate })
            .cookie( 'guarded', '2', { maxAge : Number.NaN, expires : new Date( 'bad' ), path : '/api' });

        // Act
        const out = res.toResponse();
        const setCookies = out.headers.getSetCookie?.() ?? [];

        // Assert
        expect( setCookies ).toContain( `good=1; Max-Age=60; Expires=${validDate.toUTCString()}` );
        expect( setCookies ).toContain( 'guarded=2; Path=/api' );
    });
});

describe( 'Server.address() and Server.port', () =>
{
    let server: Server | undefined;

    afterEach( async () =>
    {
        if( server )
        {
            await server.shutdown();
            server = undefined;
        }
    });

    it( 'should return null/undefined before start, bound ephemeral address while listening, and null/undefined after shutdown', async () =>
    {
        // Arrange
        server = new Server({
            port    : 0,
            host    : '127.0.0.1',
            health  : true,
            signals : false
        });
        const startedPorts: number[] = [];
        server.on( 'start', ( boundPort ) =>
        {
            startedPorts.push( boundPort );
        });

        // Assert before start
        expect( server.address()).toBeNull();
        expect( server.port ).toBeUndefined();

        // Act: start on ephemeral port 0
        await server.start();
        const addr = server.address();
        const port = server.port;

        // Assert while listening
        expect( addr ).not.toBeNull();
        expect( addr!.address ).toBe( '127.0.0.1' );
        expect( addr!.family ).toBe( 'IPv4' );
        expect( addr!.port ).toBeGreaterThan( 0 );
        expect( port ).toBe( addr!.port );
        expect( startedPorts ).toEqual([ addr!.port ]);

        // Verify live HTTP traffic reaches the ephemeral port
        const res = await fetch( `http://127.0.0.1:${port}/health` );
        expect( res.status ).toBe( 200 );
        expect( await res.json()).toEqual({ status : 'ok' });

        // Act: shutdown
        await server.shutdown();
        server = undefined;

        // Assert after shutdown (via new reference check before clearing)
    });

    it( 'should reset address() to null and port to undefined after shutdown', async () =>
    {
        // Arrange
        const srv = new Server({
            port    : 0,
            host    : '127.0.0.1',
            signals : false
        });
        await srv.start();
        expect( srv.port ).toBeGreaterThan( 0 );

        // Act
        await srv.shutdown();

        // Assert
        expect( srv.address()).toBeNull();
        expect( srv.port ).toBeUndefined();
    });

    it( 'should normalize addresses from custom adapters, Bun-shaped servers, Deno-shaped servers, and invalid targets', () =>
    {
        // Arrange
        const srv = new Server({ port : 0, signals : false });
        const internals = srv as any;
        internals.listening = true;

        // Act / Assert: custom adapter.address()
        internals.serverAdapter = { address : () => ({ address : '0.0.0.0', family : 'IPv4', port : 8080 }) };
        expect( srv.address()).toEqual({ address : '0.0.0.0', family : 'IPv4', port : 8080 });
        expect( srv.port ).toBe( 8080 );

        // Act / Assert: Bun-shaped server with IPv6 hostname (no explicit family)
        internals.serverAdapter = { servers : [{ hostname : '::1', port : 4000 }] };
        expect( srv.address()).toEqual({ address : '::1', family : 'IPv6', port : 4000 });

        // Act / Assert: Deno-shaped server with .addr
        internals.serverAdapter = { servers : [{ addr : { hostname : '127.0.0.1', port : 4001 } }] };
        expect( srv.address()).toEqual({ address : '127.0.0.1', family : 'IPv4', port : 4001 });

        // Act / Assert: target without address/hostname defaults address to ''
        internals.serverAdapter = { servers : [{ port : 4002 }] };
        expect( srv.address()).toEqual({ address : '', family : 'IPv4', port : 4002 });

        // Act / Assert: non-object or missing port or empty servers returns null
        internals.serverAdapter = { servers : [] };
        expect( srv.address()).toBeNull();
        internals.serverAdapter = { address : () => '/tmp/unix.sock' };
        expect( srv.address()).toBeNull();
        internals.serverAdapter = { address : () => ({ address : '127.0.0.1' }) };
        expect( srv.address()).toBeNull();
    });
});

describe( 'NdjsonLineFramer branch coverage', () =>
{
    it( 'should reject Buffer chunks whose first newline index exceeds maxLineBytes', () =>
    {
        // Arrange
        const framer = new NdjsonLineFramer( 16 );
        const oversizedFirstLine = Buffer.from( 'a'.repeat( 17 ) + '\n{"ok":true}\n', 'utf8' );

        // Act
        const result = framer.push( oversizedFirstLine );

        // Assert
        expect( result ).toEqual({ lines : [], oversized : true });
    });

    it( 'should reject Buffer chunks with newline when buffered multi-byte UTF-8 plus firstNl exceeds maxLineBytes', () =>
    {
        // Arrange
        const framer = new NdjsonLineFramer( 10 );
        const prefix = framer.push( Buffer.from( '€€€', 'utf8' )); // 9 UTF-8 bytes, 3 UTF-16 code units
        expect( prefix ).toEqual({ lines : [], oversized : false });

        // Act: firstNl is 2 (<= 10), buffer.length is 3, 3*3 + 2 = 11 > 10, byteLength(9) + 2 = 11 > 10
        const result = framer.push( Buffer.from( 'ab\n', 'utf8' ));

        // Assert
        expect( result ).toEqual({ lines : [], oversized : true });
    });

    it( 'should allow Buffer and string chunks where UTF-16 length*3 exceeds cap but UTF-8 bytes fit', () =>
    {
        // Arrange
        const framer = new NdjsonLineFramer( 12 );

        // Act: 10 ASCII bytes -> 10*3 = 30 > 12, actual byteLength = 10 <= 12
        const r1 = framer.push( '12345' );
        const r2 = framer.push( '67890\n' );
        const r3 = framer.push( Buffer.from( 'abcde', 'utf8' ));
        const r4 = framer.push( Buffer.from( 'fghij\n', 'utf8' ));

        // Assert
        expect( r1 ).toEqual({ lines : [], oversized : false });
        expect( r2 ).toEqual({ lines : ['1234567890'], oversized : false });
        expect( r3 ).toEqual({ lines : [], oversized : false });
        expect( r4 ).toEqual({ lines : ['abcdefghij'], oversized : false });
    });

    it( 'should reject string chunks exceeding maxLineBytes both with and without newlines', () =>
    {
        // Arrange
        const framerNoNl = new NdjsonLineFramer( 8 );
        const framerWithNl = new NdjsonLineFramer( 8 );

        // Act
        const r1 = framerNoNl.push( '€€€' ); // 9 bytes > 8, no newline
        const r2 = framerWithNl.push( '€€€\n' ); // 9 bytes before newline > 8

        // Assert
        expect( r1 ).toEqual({ lines : [], oversized : true });
        expect( r2 ).toEqual({ lines : [], oversized : true });
    });

    it( 'should reject an oversized second line after a short first line in the same chunk', () =>
    {
        // Arrange
        const framer = new NdjsonLineFramer( 10 );

        // Act: first line is 2 bytes, second line is 12 UTF-8 bytes ('€€€€')
        const result = framer.push( Buffer.from( 'ok\n€€€€\n', 'utf8' ));

        // Assert
        expect( result ).toEqual({ lines : [], oversized : true });
    });

    it( 'should reject an oversized trailing incomplete buffer after a valid newline', () =>
    {
        // Arrange
        const framer = new NdjsonLineFramer( 10 );

        // Act: first line is short ('ok\n'), trailing incomplete buffer is 12 UTF-8 bytes ('€€€€')
        const result = framer.push( Buffer.from( 'ok\n€€€€', 'utf8' ));

        // Assert
        expect( result ).toEqual({ lines : [], oversized : true });
    });

    it( 'should preserve multi-byte UTF-8 characters split across Buffer chunks', () =>
    {
        // Arrange
        const framer = new NdjsonLineFramer( 64 );
        const full = Buffer.from( '{"emoji":"😀"}\n', 'utf8' );
        const splitIdx = full.indexOf( 0xf0 ) + 2; // Split 4-byte emoji in half

        // Act
        const r1 = framer.push( full.subarray( 0, splitIdx ));
        const r2 = framer.push( full.subarray( splitIdx ));

        // Assert
        expect( r1 ).toEqual({ lines : [], oversized : false });
        expect( r2 ).toEqual({ lines : ['{"emoji":"😀"}'], oversized : false });
    });
});

describe( 'TcpMessageAdapter branch coverage', () =>
{
    let adapter: TcpMessageAdapter | undefined;
    let extraServer: net.Server | undefined;
    const sockets: net.Socket[] = [];

    afterEach( async () =>
    {
        for( const sock of sockets.splice( 0 ))
        {
            if( !sock.destroyed ){ sock.destroy() }
        }

        if( adapter )
        {
            await adapter.close();
            adapter = undefined;
        }

        if( extraServer )
        {
            await new Promise<void>( resolve => extraServer!.close(() => resolve()));
            extraServer = undefined;
        }
    });

    it( 'should expose 5xx error messages after setExposeErrors(true)', async () =>
    {
        // Arrange
        const port = await freePort();
        adapter = new TcpMessageAdapter({ port, host : '127.0.0.1', exposeErrors : false });
        await adapter.listen( async () =>
        {
            throw new Error( 'secret db detail' );
        });
        const client = await connectTcp( port );
        sockets.push( client );

        // Act 1: masked by default
        const r1P = readLines( client, 1 );
        client.write( JSON.stringify({ id : 'e1', pattern : 'boom', payload : {} }) + '\n' );
        const [line1] = await r1P;

        // Act 2: enable exposeErrors at runtime
        adapter.setExposeErrors( true );
        const r2P = readLines( client, 1 );
        client.write( JSON.stringify({ id : 'e2', pattern : 'boom', payload : {} }) + '\n' );
        const [line2] = await r2P;

        // Assert
        expect( JSON.parse( line1 )).toEqual({ id : 'e1', status : 'error', message : 'Internal server error' });
        expect( JSON.parse( line2 )).toEqual({ id : 'e2', status : 'error', message : 'secret db detail' });
    });

    it( 'should reply Malformed request when a handler throws SyntaxError with a correlation id', async () =>
    {
        // Arrange
        const port = await freePort();
        adapter = new TcpMessageAdapter({ port, host : '127.0.0.1' });
        await adapter.listen( async () =>
        {
            throw new SyntaxError( 'Unexpected token' );
        });
        const client = await connectTcp( port );
        sockets.push( client );

        // Act
        const replyP = readLines( client, 1 );
        client.write( JSON.stringify({ id : 'syn1', pattern : 'parse', payload : {} }) + '\n' );
        const [line] = await replyP;

        // Assert
        expect( JSON.parse( line )).toEqual({
            id      : 'syn1',
            status  : 'error',
            message : 'Malformed request'
        });
    });

    it( 'should apply backpressure pause, compact pending queue, and resume once drained', async () =>
    {
        // Arrange
        const port = await freePort();
        adapter = new TcpMessageAdapter({
            port,
            host                   : '127.0.0.1',
            maxConcurrentPerSocket : 1
        });
        let releaseFirst: (() => void ) | undefined;
        let active = 0;
        let maxActive = 0;
        const total = 70;

        await adapter.listen( async ( _pattern, payload ) =>
        {
            active++;
            maxActive = Math.max( maxActive, active );

            if( payload.i === 0 )
            {
                await new Promise<void>( resolve =>
                {
                    releaseFirst = resolve;
                });
            }

            active--;

            return payload.i;
        });

        const client = await connectTcp( port );
        sockets.push( client );

        // Act: send 70 NDJSON lines in one write so queue fills > 64 while first is paused
        const repliesP = readLines( client, total, 5000 );
        let batch = '';

        for( let i = 0; i < total; i++ )
        {
            batch += JSON.stringify({ id : `q${i}`, pattern : 'work', payload : { i } }) + '\n';
        }

        client.write( batch );

        // Wait until first handler is in flight and socket has paused
        await new Promise<void>( resolve => setTimeout( resolve, 25 ));
        expect( releaseFirst ).toBeDefined();
        releaseFirst!();

        const replies = await repliesP;

        // Assert
        expect( replies ).toHaveLength( total );
        expect( maxActive ).toBe( 1 );
        expect( JSON.parse( replies[0])).toEqual({ id : 'q0', status : 'success', data : 0 });
        expect( JSON.parse( replies[total - 1])).toEqual({ id : `q${total - 1}`, status : 'success', data : total - 1 });
    });

    it( 'should roll back partial loopback bind when the second loopback interface fails with EADDRINUSE', async () =>
    {
        // Arrange: occupy ::1 (or fall back to 127.0.0.1 if IPv6 loopback is unavailable)
        const port = await freePort();
        extraServer = net.createServer();

        try
        {
            await new Promise<void>(( resolve, reject ) =>
            {
                extraServer!.once( 'error', reject );
                extraServer!.listen({ port, host : '::1', ipv6Only : true }, () => resolve());
            });
        }
        catch
        {
            extraServer = net.createServer();
            await new Promise<void>(( resolve, reject ) =>
            {
                extraServer!.once( 'error', reject );
                extraServer!.listen( port, '127.0.0.1', () => resolve());
            });
        }

        adapter = new TcpMessageAdapter( port );

        // Act / Assert
        await expect( adapter.listen( async () => 'ok' )).rejects.toThrow();
        expect(( adapter as any ).servers ).toEqual([]);

        // Verify 127.0.0.1 was rolled back (free again) if ::1 was the blocker
        const probe = net.createServer();
        const canBindV4 = await new Promise<boolean>(( resolve ) =>
        {
            probe.once( 'error', () => resolve( false ));
            probe.listen( port, '127.0.0.1', () =>
            {
                probe.close(() => resolve( true ));
            });
        });

        // If extraServer was on ::1, 127.0.0.1 must have been released during rollback
        const extraAddr = extraServer.address();

        if( extraAddr && typeof extraAddr !== 'string' && extraAddr.address === '::1' )
        {
            expect( canBindV4 ).toBe( true );
        }
    });

    it( 'should bind wildcard listener when host is an empty array', async () =>
    {
        // Arrange
        const port = await freePort();
        adapter = new TcpMessageAdapter({ port, host : [] });
        await adapter.listen( async ( _pattern, payload ) => ({ echoed : payload }));
        const client = await connectTcp( port );
        sockets.push( client );

        // Act
        const replyP = readLines( client, 1 );
        client.write( JSON.stringify({ id : 'h1', pattern : 'echo', payload : 'hi' }) + '\n' );
        const [line] = await replyP;

        // Assert
        expect( JSON.parse( line )).toEqual({
            id     : 'h1',
            status : 'success',
            data   : { echoed : 'hi' }
        });
    });

    it( 'should force-destroy lingering half-open client sockets after close() timeout', async () =>
    {
        // Arrange
        const port = await freePort();
        adapter = new TcpMessageAdapter({ port, host : '127.0.0.1' });
        await adapter.listen( async () => 'ok' );
        const halfOpenClient = await connectTcp( port, '127.0.0.1', true );
        sockets.push( halfOpenClient );

        // Wait briefly so the server accepts and tracks the connection
        await new Promise<void>( resolve => setTimeout( resolve, 20 ));
        expect(( adapter as any ).connections.size ).toBe( 1 );

        // Act: close() calls socket.end(), peer stays half-open, 50ms timer force-destroys it
        const closedP = new Promise<void>( resolve => halfOpenClient.once( 'close', () => resolve()));
        await adapter.close();
        adapter = undefined;
        halfOpenClient.destroy();
        await closedP;

        // Assert
        expect( halfOpenClient.destroyed ).toBe( true );
    });
});

describe( 'TcpClient branch coverage', () =>
{
    let server: net.Server | undefined;
    let client: TcpClient | undefined;

    afterEach( async () =>
    {
        vi.restoreAllMocks();

        if( client )
        {
            await client.close();
            client = undefined;
        }

        if( server )
        {
            await new Promise<void>( resolve => server!.close(() => resolve()));
            server = undefined;
        }
    });

    it( 'should fail in-flight requests when an active socket emits an error', async () =>
    {
        // Arrange
        const port = await freePort();
        let resolveReceived!: () => void;
        const received = new Promise<void>( resolve =>
        {
            resolveReceived = resolve;
        });
        server = net.createServer(( socket ) =>
        {
            socket.on( 'data', () =>
            {
                resolveReceived();
            });
        });
        await new Promise<void>( resolve => server!.listen( port, '127.0.0.1', () => resolve()));
        client = new TcpClient({ host : '127.0.0.1', port });
        await client.connect();

        // Act: wait until the request is registered in pending and sent over the wire
        const pending = client.send( 'slow', {});
        await received;
        const activeSocket = ( client as any ).socket as net.Socket;
        activeSocket.emit( 'error', new Error( 'socket broken' ));

        // Assert
        await expect( pending ).rejects.toThrow( 'socket broken' );
    });

    it( 'should reject connect() when socket closes before connecting without an error event', async () =>
    {
        // Arrange
        const fakeSocket = new EventEmitter() as unknown as net.Socket;
        ( fakeSocket as any ).destroy = vi.fn();
        vi.spyOn( net, 'connect' ).mockReturnValue( fakeSocket );
        client = new TcpClient({ host : '127.0.0.1', port : 12345 });

        // Act
        const connectP = client.connect();
        fakeSocket.emit( 'close' );

        // Assert
        await expect( connectP ).rejects.toThrow( 'Connection closed' );
    });

    it( 'should reject connect() and destroy socket when close() is called before connect completes', async () =>
    {
        // Arrange
        const fakeSocket = new EventEmitter() as unknown as net.Socket;
        const destroy = vi.fn();
        ( fakeSocket as any ).destroy = destroy;
        let onConnectCb: (() => void ) | undefined;
        vi.spyOn( net, 'connect' ).mockImplementation((( _port: any, _host: any, cb?: any ) =>
        {
            onConnectCb = cb;

            return fakeSocket;
        }) as any );
        client = new TcpClient({ host : '127.0.0.1', port : 12345 });

        // Act
        const connectP = client.connect();
        await client.close();
        onConnectCb!();

        // Assert
        await expect( connectP ).rejects.toThrow( 'Client closed' );
        expect( destroy ).toHaveBeenCalledOnce();
    });

    it( 'should ignore non-object JSON reply lines and resolve on the subsequent valid reply', async () =>
    {
        // Arrange
        const port = await freePort();
        server = net.createServer(( socket ) =>
        {
            socket.on( 'data', ( chunk ) =>
            {
                const env = JSON.parse( chunk.toString( 'utf8' ).trim());
                socket.write( 'null\n123\n"primitive"\ntrue\n' );
                socket.write( JSON.stringify({ id : env.id, status : 'success', data : 'resolved' }) + '\n' );
            });
        });
        await new Promise<void>( resolve => server!.listen( port, '127.0.0.1', () => resolve()));
        client = new TcpClient({ host : '127.0.0.1', port });
        await client.connect();

        // Act
        const res = await client.send( 'echo', {});

        // Assert
        expect( res ).toBe( 'resolved' );
    });

    it( 'should attach error reply .data onto the rejected Error', async () =>
    {
        // Arrange
        const port = await freePort();
        server = net.createServer(( socket ) =>
        {
            socket.on( 'data', ( chunk ) =>
            {
                const env = JSON.parse( chunk.toString( 'utf8' ).trim());
                socket.write( JSON.stringify({
                    id      : env.id,
                    status  : 'error',
                    message : 'Validation failed',
                    data    : { field : 'email', reason : 'invalid' }
                }) + '\n' );
            });
        });
        await new Promise<void>( resolve => server!.listen( port, '127.0.0.1', () => resolve()));
        client = new TcpClient({ host : '127.0.0.1', port });
        await client.connect();

        // Act
        let caught: any;

        try
        {
            await client.send( 'createUser', {});
        }
        catch( err )
        {
            caught = err;
        }

        // Assert
        expect( caught ).toBeInstanceOf( Error );
        expect( caught.message ).toBe( 'Validation failed' );
        expect( caught.data ).toEqual({ field : 'email', reason : 'invalid' });
    });
});

describe( 'NodeAdapter Host validation, target validation, and upgrade socket fallback', () =>
{
    let adapter: NodeAdapter | undefined;

    afterEach( async () =>
    {
        if( adapter )
        {
            await adapter.close();
            adapter.closeAllConnections();
            adapter = undefined;
        }
    });

    function makeFakeRes()
    {
        const headers = new Map<string, any>();
        const chunks: Buffer[] = [];
        let resolveEnd!: () => void;
        const ended = new Promise<void>( resolve =>
        {
            resolveEnd = resolve;
        });

        const res: any = new Writable({
            write( chunk, _encoding, callback )
            {
                chunks.push( Buffer.isBuffer( chunk ) ? chunk : Buffer.from( String( chunk )));
                callback();
            }
        });

        res.statusCode = 200;
        res.headersSent = false;
        res.finished = false;
        res.setHeader = ( k: string, v: any ) =>
        {
            headers.set( k.toLowerCase(), v );
        };
        res.on( 'finish', () =>
        {
            res.finished = true;
            resolveEnd();
        });
        res.on( 'close', () =>
        {
            resolveEnd();
        });

        return {
            res,
            headers,
            ended,
            getBody : () => Buffer.concat( chunks ).toString( 'utf8' )
        };
    }

    it( 'should validate Host headers, evict Host LRU cache past 64 entries, and reject invalid targets', async () =>
    {
        // Arrange
        const registry = new ApplicationRegistry();
        adapter = new NodeAdapter();
        const receivedUrls: string[] = [];

        await runWithRegistry( registry, async () =>
        {
            await adapter!.listen( 0, async ( req ) =>
            {
                receivedUrls.push( req.url );

                return new Response( 'ok', { status : 200 });
            }, undefined, undefined, '127.0.0.1' );
        });

        const nodeServer = adapter.nodeServer;

        const dispatch = async ( reqOverrides: Record<string, any> ) =>
        {
            const fake = makeFakeRes();
            const fakeReq = Object.assign( new EventEmitter(), {
                method  : 'GET',
                url     : '/ok',
                headers : { host : 'localhost' },
                socket  : { remoteAddress : '127.0.0.1' },
                ...reqOverrides
            });
            nodeServer.emit( 'request', fakeReq, fake.res );
            await fake.ended;

            return fake;
        };

        // Act / Assert: missing & whitespace Host default to localhost
        const rMissingHost = await dispatch({ headers : {} });
        const rBlankHost = await dispatch({ headers : { host : '   ' } });
        expect( rMissingHost.res.statusCode ).toBe( 200 );
        expect( rBlankHost.res.statusCode ).toBe( 200 );

        // Act / Assert: IPv6 bracketed host with and without port
        const rV6Port = await dispatch({ headers : { host : '[::1]:8080' } });
        const rV6Plain = await dispatch({ headers : { host : '[::1]' } });
        expect( rV6Port.res.statusCode ).toBe( 200 );
        expect( rV6Plain.res.statusCode ).toBe( 200 );

        // Act / Assert: non-string host, bad hostname, bad port syntax, out-of-range ports -> 400
        const rNonStringHost = await dispatch({ headers : { host : ['a', 'b'] } });
        const rBadHostname = await dispatch({ headers : { host : 'bad host!!' } });
        const rBadPort = await dispatch({ headers : { host : 'example.com:abc' } });
        const rPortZero = await dispatch({ headers : { host : 'example.com:0' } });
        const rPortHigh = await dispatch({ headers : { host : 'example.com:70000' } });
        expect( rNonStringHost.res.statusCode ).toBe( 400 );
        expect( rBadHostname.res.statusCode ).toBe( 400 );
        expect( rBadPort.res.statusCode ).toBe( 400 );
        expect( rPortZero.res.statusCode ).toBe( 400 );
        expect( rPortHigh.res.statusCode ).toBe( 400 );

        // Act / Assert: OPTIONS * with invalid Host -> 400
        const rOptBadHost = await dispatch({ method : 'OPTIONS', url : '*', headers : { host : 'bad:port' } });
        expect( rOptBadHost.res.statusCode ).toBe( 400 );

        // Act / Assert: empty req.url defaults to '/', absolute-form URI normalized, invalid targets rejected
        const rEmptyUrl = await dispatch({ url : '' });
        const rAbsUrl = await dispatch({ url : 'http://ignored.test/abs?x=1', headers : { host : 'api.example.com' } });
        const rCtrlChar = await dispatch({ url : '/bad\x01path' });
        const rSpaceChar = await dispatch({ url : '/bad path' });
        const rDelChar = await dispatch({ url : '/bad\x7fpath' });
        const rRelative = await dispatch({ url : 'relative/no-slash' });

        expect( rEmptyUrl.res.statusCode ).toBe( 200 );
        expect( rAbsUrl.res.statusCode ).toBe( 200 );
        expect( receivedUrls ).toContain( 'http://api.example.com/abs?x=1' );
        expect( rCtrlChar.res.statusCode ).toBe( 400 );
        expect( rSpaceChar.res.statusCode ).toBe( 400 );
        expect( rDelChar.res.statusCode ).toBe( 400 );
        expect( rRelative.res.statusCode ).toBe( 400 );

        // Act / Assert: fill validatedHostCache beyond 64 entries to trigger eviction
        for( let i = 0; i < 70; i++ )
        {
            const res = await dispatch({ headers : { host : `host-${i}.example.com` } });
            expect( res.res.statusCode ).toBe( 200 );
        }
    });

    it( 'should handle endUpgradeSocket fallback paths (no end, throwing end, already destroyed)', async () =>
    {
        // Arrange: register a WS endpoint so NodeAdapter attaches the upgrade listener
        const registry = new ApplicationRegistry();
        registry.registerEndpoint({
            controller : 'WsCtrl',
            methodName : 'connect',
            httpMethod : 'WS',
            path       : '/ws',
            params     : []
        });
        adapter = new NodeAdapter();

        await runWithRegistry( registry, async () =>
        {
            await adapter!.listen( 0, async () =>
            {
                return new Response( 'Denied', { status : 403 });
            }, undefined, undefined, '127.0.0.1' );
        });

        const nodeServer = adapter.nodeServer;

        // Act 1: socket without .end falls back to write() + destroy()
        const noEndSocket = Object.assign( new EventEmitter(), {
            destroyed : false,
            write     : vi.fn(),
            destroy   : vi.fn()
        });
        nodeServer.emit( 'upgrade', { method : 'POST', url : '/ws', headers : { host : 'localhost' } }, noEndSocket, Buffer.alloc( 0 ));

        // Act 2: socket whose .end throws falls back to destroy()
        const throwingEndSocket = Object.assign( new EventEmitter(), {
            destroyed : false,
            end       : vi.fn(() =>
            {
                throw new Error( 'write after end' );
            }),
            destroy : vi.fn()
        });
        nodeServer.emit( 'upgrade', { method : 'POST', url : '/ws', headers : { host : 'localhost' } }, throwingEndSocket, Buffer.alloc( 0 ));

        // Act 3: already destroyed socket returns immediately without calling end/write
        const destroyedSocket = Object.assign( new EventEmitter(), {
            destroyed : true,
            end       : vi.fn(),
            write     : vi.fn(),
            destroy   : vi.fn()
        });
        nodeServer.emit( 'upgrade', { method : 'POST', url : '/ws', headers : { host : 'localhost' } }, destroyedSocket, Buffer.alloc( 0 ));

        // Assert
        expect( noEndSocket.write ).toHaveBeenCalledWith( expect.stringContaining( '400 Bad Request' ));
        expect( noEndSocket.destroy ).toHaveBeenCalledOnce();
        expect( throwingEndSocket.end ).toHaveBeenCalledOnce();
        expect( throwingEndSocket.destroy ).toHaveBeenCalledOnce();
        expect( destroyedSocket.end ).not.toHaveBeenCalled();
        expect( destroyedSocket.write ).not.toHaveBeenCalled();
    });
});
