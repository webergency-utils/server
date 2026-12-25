import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BunAdapter } from '../src/adapters/bun-adapter.js';
import { ApplicationRegistry, runWithRegistry } from '../src/core/registry.js';
import { setModuleMeta } from '../src/core/symbols.js';

describe( 'BunAdapter 100% coverage', () =>
{
    let originalBun: any;
    let serveSpy: any;
    let lastServeOptions: any;
    let stopMock: ReturnType<typeof vi.fn>;

    beforeEach(() =>
    {
        originalBun = ( globalThis as any ).Bun;
        lastServeOptions = undefined;
        stopMock = vi.fn();
        const fakeServe = ( opts: any ) =>
        {
            lastServeOptions = opts;

            return { stop : stopMock };
        };

        if( originalBun )
        {
            serveSpy = vi.spyOn( originalBun, 'serve' ).mockImplementation( fakeServe );
        }
        else
        {
            ( globalThis as any ).Bun = { serve : fakeServe };
        }
    });

    afterEach(() =>
    {
        if( serveSpy )
        {
            serveSpy.mockRestore();
            serveSpy = undefined;
        }
        else if( originalBun === undefined )
        {
            delete ( globalThis as any ).Bun;
        }

        vi.restoreAllMocks();
    });

    it( 'resolves ep.files, module files, fileLimit undefined/larger, plain TLS, and websocket events', async () =>
    {
        // Arrange
        const registry = new ApplicationRegistry();

        class ModWithFiles {}
        setModuleMeta( ModWithFiles, { files : { maxFileSize : '2mb', maxFiles : 2 } });
        const modInst = { moduleClass : ModWithFiles };

        // Register WS + file endpoints
        ( registry as any ).endpoints = [
            {
                controller : 'FileCtrl',
                httpMethod : 'POST',
                path       : '/up1',
                files      : { maxTotalSize : '50mb' },
                params     : [{ source : 'File' }]
            },
            {
                controller : 'ModFileCtrl',
                httpMethod : 'POST',
                path       : '/up2',
                params     : [{ source : 'Body' }]
            },
            {
                controller : 'WsCtrl',
                httpMethod : 'WS',
                path       : '/ws',
                params     : [],
                meta       : { wsOptions : { maxPayload : 1024 } }
            }
        ];
        ( registry as any ).getControllerModule = ( name: string ) => name === 'ModFileCtrl' ? modInst : undefined;

        const adapter = new BunAdapter();

        await runWithRegistry( registry, async () =>
        {
            // Act — plain TLS (no requestCert/SNI)
            await adapter.listen( 0, async () => new Response( 'ok' ), {
                key  : 'fake-key',
                cert : 'fake-cert'
            });

            // Assert — serveOptions.tls populated and maxRequestBodySize expanded by ep.files
            expect( lastServeOptions.tls ).toBeDefined();
            expect( lastServeOptions.maxRequestBodySize ).toBeGreaterThanOrEqual( 50 * 1024 * 1024 );

            // Exercise WS callbacks before connection is set, pong, error with listener, close
            const emitter = new EventEmitter();
            const onMsg = vi.fn();
            const onPong = vi.fn();
            const onErr = vi.fn();
            emitter.on( 'message', onMsg );
            emitter.on( 'pong', onPong );
            emitter.on( 'error', onErr );

            const fakeWs = {
                data : {
                    metadata : { meta : {} },
                    emitter
                },
                close : vi.fn(),
                ping  : vi.fn(),
                send  : vi.fn()
            };

            lastServeOptions.websocket.message( fakeWs, 'early' );
            expect( onMsg ).toHaveBeenCalledWith( 'early' );

            lastServeOptions.websocket.pong( fakeWs );
            expect( onPong ).toHaveBeenCalledTimes( 1 );

            lastServeOptions.websocket.error( fakeWs, new Error( 'ws-err' ));
            expect( onErr ).toHaveBeenCalledTimes( 1 );

            // Open creates BunServerWebSocket; cover error stopping heartbeat & flushBufferedMessages with 0 listeners
            const connEmitter = new EventEmitter();
            const openWs = {
                data : {
                    metadata : { meta : {} },
                    params   : {},
                    query    : {},
                    headers  : new Headers(),
                    request  : new Request( 'http://localhost/ws' ),
                    emitter  : connEmitter
                },
                close : vi.fn(),
                ping  : vi.fn(),
                send  : vi.fn()
            };
            lastServeOptions.websocket.open( openWs );
            openWs.data.connection.handleMessage( 'buffered-1' );
            openWs.data.connection.flushBufferedMessages();
            connEmitter.emit( 'error', new Error( 'hb-stop' ));

            // Upgrade failure returns 400
            const failReq = new Request( 'http://localhost/ws' ) as any;
            failReq.bunServer = { upgrade : () => false };
            const failRes = await adapter.upgrade( failReq, {}, {});
            expect( failRes.status ).toBe( 400 );

            await adapter.close();
            adapter.closeAllConnections();
        });
    });

    it( 'returns MAX_SAFE_INTEGER when fileLimit is undefined (unlimited)', async () =>
    {
        // Arrange
        const registry = new ApplicationRegistry();
        ( registry as any ).endpoints = [
            {
                controller : 'UnlimCtrl',
                httpMethod : 'POST',
                path       : '/up',
                files      : { maxTotalSize : false },
                params     : [{ source : 'File' }]
            }
        ];

        const adapter = new BunAdapter();

        await runWithRegistry( registry, async () =>
        {
            await adapter.listen( 0, async () => new Response( 'ok' ));
            expect( lastServeOptions.maxRequestBodySize ).toBe( Number.MAX_SAFE_INTEGER );
            await adapter.close();
        });
    });

    it( 'delegates listen, upgrade, close, and closeAllConnections to NodeTlsCompat when mTLS is requested', async () =>
    {
        // Arrange
        const adapter = new BunAdapter();
        const nodeTls = ( adapter as any ).nodeTls;
        const fakeServer = { id : 'tls-srv' };
        let isActive = false;

        Object.defineProperty( nodeTls, 'server', { get : () => fakeServer, configurable : true });
        vi.spyOn( nodeTls, 'listen' ).mockImplementation( async () =>
        {
            isActive = true;
        });
        Object.defineProperty( nodeTls, 'active', { get : () => isActive, configurable : true });
        Object.defineProperty( nodeTls, 'hasClosingConnections', { get : () => isActive, configurable : true });
        const upgradeSpy = vi.spyOn( nodeTls, 'upgrade' ).mockReturnValue( new Response( null, { status : 200 }));
        const closeSpy = vi.spyOn( nodeTls, 'close' ).mockResolvedValue( undefined );
        const closeAllSpy = vi.spyOn( nodeTls, 'closeAllConnections' ).mockReturnValue( undefined );

        // Act
        await adapter.listen( 0, async () => new Response( 'ok' ), {
            key         : 'k',
            cert        : 'c',
            requestCert : true
        });
        const upRes = await adapter.upgrade( new Request( 'http://localhost/' ), {}, {});
        adapter.closeAllConnections();
        await adapter.close();

        // Assert
        expect( upRes.status ).toBe( 200 );
        expect( upgradeSpy ).toHaveBeenCalledTimes( 1 );
        expect( closeAllSpy ).toHaveBeenCalledTimes( 1 );
        expect( closeSpy ).toHaveBeenCalledTimes( 1 );
    });
});
