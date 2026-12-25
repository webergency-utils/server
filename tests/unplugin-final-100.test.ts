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

describe( 'final adapter coverage', () =>
{
    it( 'covers formatUpgradeRejection hop-by-hop header skipping and rawDisconnected abort', async () =>
    {
        const adapter = new NodeAdapter();
        const reg = new ApplicationRegistry();
        reg.registerEndpoint({
            controller   : 'WsC',
            methodName   : 'm',
            httpMethod   : 'WS',
            path         : '/ws',
            params       : [],
            guards       : [],
            interceptors : [],
            middlewares  : [],
            meta         : { ws : true }
        } as any );

        await runWithRegistry( reg, async () =>
        {
            await adapter.listen( 0, async ( req: Request ) =>
            {
                const u = new URL( req.url );

                if( u.pathname === '/disc' )
                {
                    const sig = ( req as any ).__getDisconnectSignal?.();

                    return new Response( sig?.aborted ? 'aborted' : 'alive' );
                }

                return new Response( 'denied', {
                    status  : 403,
                    headers : {
                        connection          : 'close',
                        'content-length'    : '6',
                        'transfer-encoding' : 'chunked',
                        'x-keep'            : 'yes'
                    }
                });
            });
        });

        // L354: rawDisconnected() true inside __getDisconnectSignal()
        const resObj = new EventEmitter() as any;
        resObj.headersSent = false;
        resObj.destroyed = false;
        resObj.writableEnded = false;
        resObj.finished = false;
        resObj.statusCode = 200;
        resObj.setHeader = vi.fn();
        resObj.write = vi.fn(() => true );
        resObj.end = vi.fn();
        resObj.destroy = vi.fn();
        await capturedHandler!({
            method    : 'GET',
            url       : '/disc',
            headers   : { host : 'example.com' },
            aborted   : true,
            destroyed : true,
            socket    : { destroyed : true }
        }, resObj );

        // L191: formatUpgradeRejection skips hop-by-hop headers
        const sock = new EventEmitter() as any;
        sock.destroyed = false;
        sock.write = vi.fn();
        sock.end = vi.fn();
        sock.destroy = vi.fn();
        await capturedUpgrade!({
            method  : 'GET',
            url     : '/ws',
            headers : { host : 'example.com', upgrade : 'websocket', connection : 'Upgrade' },
            socket  : sock
        }, sock, Buffer.alloc( 0 ));
        expect( sock.end.mock.calls.length + sock.write.mock.calls.length ).toBeGreaterThan( 0 );
    });
});
