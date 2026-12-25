import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';

const fakeHttpServer = new EventEmitter() as any;
let capturedHandler: (( req: any, res: any ) => Promise<void> ) | undefined;
let capturedUpgrade: (( req: any, socket: any, head: any ) => Promise<void> ) | undefined;

fakeHttpServer.listen = ( _p: number, _h: any, cb?: () => void ) =>
{
    if( typeof _h === 'function' ){ _h() }
    else { cb?.() }
};
fakeHttpServer.close = ( cb?: () => void ) => { cb?.() };
fakeHttpServer.on( 'newListener', ( ev: string, listener: any ) =>
{
    if( ev === 'upgrade' ){ capturedUpgrade = listener }
});

vi.mock( 'http', async () =>
{
    const actual = await vi.importActual<typeof import( 'http' )>( 'http' );

    return {
        ...actual,
        createServer : ( fn: any ) =>
        {
            capturedHandler = fn;

            return fakeHttpServer;
        }
    };
});

import { NodeAdapter } from '../src/adapters/node-adapter.js';
import { ApplicationRegistry, runWithRegistry } from '../src/core/registry.js';
import { ServerResponse } from '../src/core/types.js';

describe( 'NodeAdapter 100% coverage', () =>
{
    it( 'covers server setter, invalid Host ports, hop-by-hop response headers, pre-disconnected signal, handler throw 500, direct empty res, res error destroying stream, TLS upgrade peer cert, WS non-GET 400, closeAllConnections, flushBufferedMessages 0 listeners, WS backpressure 1008, and socket close timer clear', async () =>
    {
        const adapter = new NodeAdapter();
        const registry = new ApplicationRegistry();

        // server setter: undefined clears, non-empty overwrites index 0
        const s1 = { id : 1 } as any;
        const s2 = { id : 2 } as any;
        adapter.server = s1;
        adapter.server = s2;
        expect( adapter.server ).toBe( s2 );
        adapter.server = undefined;
        expect( adapter.server ).toBeUndefined();

        // Non-GET WebSocket upgrade returns 400
        const badWs = await adapter.upgrade( new Request( 'http://localhost/ws', { method : 'POST' }), {}, {});
        expect( badWs.status ).toBe( 400 );

        // closeAllConnections() closes open wsConnections
        const wsCloseSpy = vi.fn();
        ( adapter as any ).wsConnections.add({ close : wsCloseSpy });
        adapter.closeAllConnections();
        expect( wsCloseSpy ).toHaveBeenCalledWith( 1001, 'Going Away' );

        // Register a WS endpoint so upgrade listener is attached
        registry.registerEndpoint({
            controller   : 'WsCtrl',
            methodName   : 'echo',
            httpMethod   : 'WS',
            path         : '/ws',
            params       : [],
            guards       : [],
            interceptors : [],
            middlewares  : [],
            meta         : { ws : true, wsOptions : { maxBackpressure : 1 } }
        } as any );
        registry.registerController( 'WsCtrl', {
            echo : () => {}
        });


        await runWithRegistry( registry, async () =>
        {
            await adapter.listen( 0, async ( req: Request ) =>
            {
                const url = new URL( req.url );

                if( url.pathname === '/throw' )
                {
                    throw new Error( 'handler-boom' );
                }

                if( url.pathname === '/disconnect' )
                {
                    const sig = ( req as any ).__getDisconnectSignal?.();

                    return new Response( sig?.aborted ? 'aborted' : 'alive' );
                }

                if( url.pathname === '/empty' )
                {
                    return new ServerResponse().status( 200 ).stream( '' ).toResponse();
                }

                if( url.pathname === '/stream-err' )
                {
                    return new Response( new ReadableStream({
                        start( c ) { c.enqueue( new Uint8Array([ 1, 2 ])) }
                    }));
                }

                if( url.pathname === '/ws' )
                {
                    return adapter.upgrade( req, { controller : 'WsCtrl', methodName : 'echo', httpMethod : 'WS', path : '/ws', params : [], guards : [], interceptors : [], middlewares : [], meta : { ws : true, wsOptions : { maxBackpressure : 1 } } }, {});
                }

                return new Response( 'ok', {
                    headers : {
                        connection          : 'keep-alive',
                        'content-length'    : '2',
                        'transfer-encoding' : 'chunked',
                        'x-keep'            : 'yes'
                    }
                });
            });
        });

        const makeFakeRes = () =>
        {
            const res = new EventEmitter() as any;
            res.headersSent = false;
            res.destroyed = false;
            res.writableEnded = false;
            res.finished = false;
            res.statusCode = 200;
            res.setHeader = vi.fn();
            res.end = vi.fn(() => { res.writableEnded = true });
            res.write = vi.fn(() => true );
            res.destroy = vi.fn(() => { res.destroyed = true });

            return res;
        };

        // Invalid Host header ports (non-numeric & out of range)
        const rBadPort1 = makeFakeRes();
        await capturedHandler!({ method : 'GET', url : '/', headers : { host : 'example.com:abc' }, socket : {} }, rBadPort1 );
        expect( rBadPort1.statusCode ).toBe( 400 );

        const rBadPort2 = makeFakeRes();
        await capturedHandler!({ method : 'GET', url : '/', headers : { host : 'example.com:99999' }, socket : {} }, rBadPort2 );
        expect( rBadPort2.statusCode ).toBe( 400 );

        // Hop-by-hop response headers skipped + TLS peer cert attached
        const rHeaders = makeFakeRes();
        await capturedHandler!({
            method  : 'GET',
            url     : '/',
            headers : { host : 'example.com:8080' },
            socket  : {
                remoteAddress      : '1.2.3.4',
                encrypted          : true,
                authorized         : true,
                getPeerCertificate : () => ({ subject : { CN : 'client' } })
            }
        }, rHeaders );
        expect( rHeaders.setHeader ).toHaveBeenCalledWith( 'x-keep', 'yes' );

        // Pre-disconnected request aborts lazy signal immediately
        const rDisc = makeFakeRes();
        await capturedHandler!({
            method    : 'GET',
            url       : '/disconnect',
            headers   : { host : 'example.com' },
            destroyed : true,
            socket    : { destroyed : true }
        }, rDisc );

        // Handler throwing returns 500
        const rThrow = makeFakeRes();
        await capturedHandler!({ method : 'GET', url : '/throw', headers : { host : 'example.com' }, socket : {} }, rThrow );
        expect( rThrow.statusCode ).toBe( 500 );
        expect( rThrow.end ).toHaveBeenCalledWith( 'Internal Server Error' );

        // Direct empty response calls res.end() with no body arg
        const rEmpty = makeFakeRes();
        await capturedHandler!({ method : 'GET', url : '/empty', headers : { host : 'example.com' }, socket : {} }, rEmpty );
        expect( rEmpty.end ).toHaveBeenCalledWith();

        // Streaming response attaches res.on('error') which destroys nodeBody
        const rStream = makeFakeRes();
        await capturedHandler!({ method : 'GET', url : '/stream-err', headers : { host : 'example.com' }, socket : {} }, rStream );
        rStream.emit( 'error', new Error( 'client-reset' ));

        // Upgrade handler attaches TLS peer cert and creates NodeServerWebSocket
        const wsSock = new EventEmitter() as any;
        wsSock.destroyed = false;
        wsSock.writable = true;
        wsSock.writableLength = 0;
        wsSock.remoteAddress = '127.0.0.1';
        wsSock.authorized = true;
        wsSock.getPeerCertificate = () => ({ subject : { CN : 'ws-client' } });
        wsSock.write = vi.fn(() => 
        {
            wsSock.writableLength = 100;

            return true; 
        });
        wsSock.end = vi.fn(( cb?: () => void ) => { cb?.() });
        wsSock.destroy = vi.fn(() => { wsSock.destroyed = true });
        wsSock.removeAllListeners = vi.fn();

        if( capturedUpgrade )
        {
            await runWithRegistry( registry, async () =>
            {
                await capturedUpgrade!({
                    method  : 'GET',
                    url     : '/ws',
                    headers : {
                        host                : 'example.com',
                        upgrade             : 'websocket',
                        connection          : 'Upgrade',
                        'sec-websocket-key' : 'dGhlIHNhbXBsZSBub25jZQ=='
                    },
                    socket : wsSock
                }, wsSock, Buffer.alloc( 0 ));
            });
            await new Promise(( r ) => setTimeout( r, 10 ));
        }

        // Pull created WS connection from wsConnections (or test close/backpressure directly)
        const capturedWsConn = [ ...( adapter as any ).wsConnections ][0];

        if( capturedWsConn )
        {
            ( capturedWsConn as any ).bufferedMessages = [ 'early' ];
            capturedWsConn.flushBufferedMessages();
            // Send triggers flushTx returning false -> closes with 1008 -> registers close listener
            capturedWsConn.send( 'big-payload' );
            wsSock.emit( 'close' );
        }

        await adapter.close();
    });
});
