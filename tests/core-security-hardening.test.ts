import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import http from 'node:http';
import { Server } from '../src/server.js';
import { Router } from '../src/core/router.js';
import { ApplicationRegistry, getRegistry, runWithRegistry } from '../src/core/registry.js';
import { Context as RequestContextStore } from '../src/core/context.js';
import { RequestProcessor } from '../src/core/request-processor.js';
import { ServerRequest } from '../src/core/server-request.js';
import { ServerResponse, SeoFallthrough, ForwardIntent, tagDirectResponse, getDirectResponseBody } from '../src/core/types.js';
import { WEBERGENCY_BRANCH_SERIALIZERS, getBranchSerializers } from '../src/core/symbols.js';
import { NodeAdapter } from '../src/adapters/node-adapter.js';
import { BunAdapter } from '../src/adapters/bun-adapter.js';
import { DenoAdapter } from '../src/adapters/deno-adapter.js';
import { Microservice } from '../src/microservice/microservice.js';
import { TcpMessageAdapter } from '../src/microservice/tcp-adapter.js';
import { TcpClient } from '../src/microservice/tcp-client.js';
import { NdjsonLineFramer } from '../src/microservice/ndjson-framer.js';
import { Controller, Scope } from '../src/decorators.js';
import { BadRequestError } from '../src/errors.js';
import { registerFormat } from '../src/index.js';
import { vCustom, vObject, vObjectShell, vProps, vString, vNumber, isFormatValid, unregisterFormat } from '@webergency-utils/typechecker/runtime/validators';
import { ParseError, parseHeaders, parseJson } from '@webergency-utils/typechecker/runtime/parse';

function registerEndpoint( server: Server, ep: any ): void
{
    server.registry.registerEndpoint({
        params       : [],
        guards       : [],
        interceptors : [],
        meta         : {},
        ...ep
    });
}

describe( 'Core Security, Lifecycle, WS, Microservice & typechecker@0.12.0 Hardening', () =>
{
    afterEach(() =>
    {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    describe( '1. Guard validation & body caching', () =>
    {
        it( 'should block guard execution, interceptors, and 0-param HTTP handler when guard param validation fails', async () =>
        {
            const events: string[] = [];
            const server = new Server({ port : 0, signals : false });

            server.registry.registerGuard( 'StrictGuard', {
                use : ( token: string ) =>
                {
                    events.push( `guard:${token}` );
                }
            });
            server.registry.registerInterceptor( 'TraceInterceptor', {
                intercept : async ( _req: any, next: () => Promise<any> ) =>
                {
                    events.push( 'interceptor' );

                    return await next();
                }
            });
            server.registry.registerController( 'ZeroParamCtrl', {
                ping : () =>
                {
                    events.push( 'handler' );

                    return { ok : true };
                }
            });
            registerEndpoint( server, {
                controller   : 'ZeroParamCtrl',
                methodName   : 'ping',
                httpMethod   : 'GET',
                path         : '/zero-param',
                params       : [],
                interceptors : ['TraceInterceptor'],
                guards       : [{
                    type      : 'class',
                    name      : 'StrictGuard',
                    resolvers : [],
                    isAsync   : false,
                    params    : [{
                        source    : 'Header',
                        name      : 'x-token',
                        validator : ( v: any, path: string, ctx: any ) =>
                        {
                            if( typeof v !== 'string' || v.length < 5 )
                            {
                                ctx.success = false;
                                ctx.errors.push({ path, error : 'MinLength<5>', value : v });
                            }

                            return v;
                        }
                    }]
                }]
            });

            const res = await server.fetch( new Request( 'http://localhost/zero-param', {
                headers : { 'x-token' : 'no' }
            }));

            expect( res.status ).toBe( 400 );
            expect( events ).toEqual([]);
            const body = await res.json();
            expect( body.success ).toBe( false );
            expect( body.errors[0].path ).toBe( 'x-token' );
        });

        it( 'should reject 0-param RPC endpoint before guard and interceptors when guard param validation fails', async () =>
        {
            const events: string[] = [];
            const registry = new ApplicationRegistry();
            registry.registerGuard( 'RpcGuard', {
                use : () => { events.push( 'guard' ) }
            });
            registry.registerInterceptor( 'RpcInterceptor', {
                intercept : async ( _req: any, next: () => Promise<any> ) =>
                {
                    events.push( 'interceptor' );

                    return await next();
                }
            });
            registry.registerController( 'RpcCtrl', {
                action : () =>
                {
                    events.push( 'handler' );

                    return 'ok';
                }
            });

            const ep = {
                controller   : 'RpcCtrl',
                methodName   : 'action',
                httpMethod   : 'RPC' as const,
                path         : 'rpc.guarded',
                params       : [],
                interceptors : ['RpcInterceptor'],
                meta         : {},
                guards       : [{
                    type      : 'class' as const,
                    name      : 'RpcGuard',
                    resolvers : [],
                    isAsync   : false,
                    params    : [{
                        source    : 'Body' as const,
                        validator : ( v: any, path: string, ctx: any ) =>
                        {
                            ctx.success = false;
                            ctx.errors.push({ path, error : 'InvalidPayload', value : v });

                            return v;
                        }
                    }]
                }]
            };

            await expect(
                runWithRegistry( registry, () => RequestProcessor.executeRpc( ep, { bad : true }))
            ).rejects.toMatchObject({ status : 400 });

            expect( events ).toEqual([]);
        });

        it( 'should not let guard @Body("strip") overwrite sreq cached body for the endpoint handler', async () =>
        {
            const server = new Server({ port : 0, signals : false });
            let guardBody: any;
            let handlerBody: any;

            const guardParser = ( raw: string ) =>
            {
                const obj = JSON.parse( raw );

                return { role : obj.role };
            };
            const handlerParser = ( raw: string ) =>
            {
                const obj = JSON.parse( raw );

                if( typeof obj.secret !== 'string' )
                {
                    throw new ParseError( 'secret', 'Type<string>' );
                }

                return { role : obj.role, secret : obj.secret };
            };

            server.registry.registerGuard( 'RoleBodyGuard', {
                use : ( b: any ) => { guardBody = b }
            });
            server.registry.registerController( 'BodyCtrl', {
                submit : ( b: any ) =>
                {
                    handlerBody = b;

                    return b;
                }
            });
            registerEndpoint( server, {
                controller : 'BodyCtrl',
                methodName : 'submit',
                httpMethod : 'POST',
                path       : '/guarded-body',
                guards     : [{
                    type      : 'class',
                    name      : 'RoleBodyGuard',
                    resolvers : [],
                    isAsync   : false,
                    params    : [{
                        source : 'Body',
                        mode   : 'strip',
                        parser : guardParser
                    }]
                }],
                params : [{
                    source : 'Body',
                    mode   : 'strip',
                    parser : handlerParser
                }]
            });

            const res = await server.fetch( new Request( 'http://localhost/guarded-body', {
                method  : 'POST',
                headers : { 'content-type' : 'application/json' },
                body    : JSON.stringify({ role : 'admin', secret : 'top-secret' })
            }));

            expect( res.status ).toBe( 200 );
            expect( guardBody ).toEqual({ role : 'admin' });
            expect( handlerBody ).toEqual({ role : 'admin', secret : 'top-secret' });
        });
    });

    describe( '2. Node stream crash protection & SSE backpressure', () =>
    {
        it( 'should not crash Node with uncaughtException when an SSE/stream body errors mid-stream', async () =>
        {
            const uncaught: Error[] = [];
            const onUncaught = ( err: Error ) => { uncaught.push( err ) };
            process.on( 'uncaughtException', onUncaught );

            const server = new Server({ port : 0, host : '127.0.0.1', signals : false });
            server.registry.registerController( 'SseErrCtrl', {
                async *events()
                {
                    yield { data : 'first' };
                    await new Promise( r => setTimeout( r, 15 ));
                    throw new Error( 'mid-stream-boom' );
                }
            });
            registerEndpoint( server, {
                controller : 'SseErrCtrl',
                methodName : 'events',
                httpMethod : 'GET',
                path       : '/sse-err',
                meta       : { sse : true }
            });

            try
            {
                await server.start();
                const port = server.port!;

                const received = await new Promise<string>(( resolve ) =>
                {
                    let data = '';
                    const req = http.get({ host : '127.0.0.1', port, path : '/sse-err' }, ( res ) =>
                    {
                        res.on( 'data', ( c ) => { data += c.toString() });
                        res.on( 'end', () => resolve( data ));
                        res.on( 'close', () => resolve( data ));
                        res.on( 'error', () => resolve( data ));
                    });
                    req.on( 'error', () => resolve( data ));
                });

                await new Promise( r => setTimeout( r, 40 ));
                expect( received ).toContain( 'data: first' );
                expect( uncaught ).toEqual([]);
            }
            finally
            {
                process.off( 'uncaughtException', onUncaught );
                await server.shutdown();
            }
        });

        it( 'should skip writing headers/body in NodeAdapter when res is already destroyed or ended', async () =>
        {
            const registry = new ApplicationRegistry();
            const adapter = new NodeAdapter();
            let cancelCalled = false;

            await runWithRegistry( registry, async () =>
            {
                await adapter.listen( 0, async () =>
                {
                    const body = new ReadableStream({
                        cancel() { cancelCalled = true }
                    });

                    return new Response( body, { status : 200 });
                }, undefined, undefined, '127.0.0.1' );

                const reqListener = adapter.nodeServer.listeners( 'request' )[0];
                const fakeRes: any = new EventEmitter();
                fakeRes.destroyed = true;
                fakeRes.writableEnded = false;
                fakeRes.setHeader = vi.fn();
                fakeRes.end = vi.fn();

                await reqListener({ method : 'GET', url : '/gone', headers : { host : 'localhost' } }, fakeRes );

                expect( fakeRes.setHeader ).not.toHaveBeenCalled();
                expect( fakeRes.end ).not.toHaveBeenCalled();
                expect( cancelCalled ).toBe( true );

                await adapter.close();
            });
        });

        it( 'should apply pull-based backpressure on SSE streams and handle pre-aborted & mid-stream aborts cleanly', async () =>
        {
            const server = new Server({ port : 0, signals : false });
            let produced = 0;
            let finallyRan = false;

            server.registry.registerController( 'SsePullCtrl', {
                async *stream()
                {
                    try
                    {
                        for( let i = 1; i <= 10; i++ )
                        {
                            produced = i;
                            yield { data : `msg-${i}` };
                        }
                    }
                    finally
                    {
                        finallyRan = true;
                    }
                }
            });
            registerEndpoint( server, {
                controller : 'SsePullCtrl',
                methodName : 'stream',
                httpMethod : 'GET',
                path       : '/sse-pull',
                meta       : { sse : true }
            });

            // 1. Pull backpressure: reading 1 chunk does NOT eagerly drain all 10 chunks
            const res = await server.fetch( new Request( 'http://localhost/sse-pull' ));
            const reader = res.body!.getReader();
            const first = await reader.read();
            expect( new TextDecoder().decode( first.value )).toContain( 'data: msg-1' );
            await new Promise( r => setTimeout( r, 20 ));
            expect( produced ).toBeLessThanOrEqual( 2 );
            await reader.cancel();
            expect( finallyRan ).toBe( true );

            // 2. Pre-aborted signal closes immediately without producing chunks
            produced = 0;
            const ac = new AbortController();
            ac.abort();
            const ep = server.registry.getEndpoints()[0];
            const sreq = new ServerRequest( new Request( 'http://localhost/sse-pull' ), { signal : ac.signal });
            const abortedRes = await RequestProcessor.execute( ep, sreq, undefined, server.registry );
            expect( abortedRes.status ).toBe( 408 );
            expect( produced ).toBe( 0 );

            // 3. Mid-stream abort closes stream controller even when iterator.next() is blocked
            let releasePending!: () => void;
            let blockedFinally = false;
            server.registry.registerController( 'SseBlockedCtrl', {
                async *blocked()
                {
                    try
                    {
                        yield { data : 'initial' };
                        await new Promise<void>( r => { releasePending = r });
                        yield { data : 'never' };
                    }
                    finally
                    {
                        blockedFinally = true;
                    }
                }
            });
            registerEndpoint( server, {
                controller : 'SseBlockedCtrl',
                methodName : 'blocked',
                httpMethod : 'GET',
                path       : '/sse-blocked',
                meta       : { sse : true }
            });
            const ep2 = server.registry.getEndpoints()[1];
            const ac2 = new AbortController();
            const sreq2 = new ServerRequest( new Request( 'http://localhost/sse-blocked' ), { signal : ac2.signal });
            const res2 = await RequestProcessor.execute( ep2, sreq2, undefined, server.registry );
            const reader2 = res2.body!.getReader();
            const c1 = await reader2.read();
            expect( new TextDecoder().decode( c1.value )).toContain( 'data: initial' );

            const nextRead = reader2.read();
            await new Promise( r => setTimeout( r, 10 ));
            ac2.abort();
            const doneResult = await nextRead;
            expect( doneResult.done ).toBe( true );
            releasePending();
            await new Promise( r => setTimeout( r, 10 ));
            expect( blockedFinally ).toBe( true );
        });
    });

    describe( '3. DI lifecycle, memory leaks, dual-package safety & Server shutdown/start', () =>
    {
        it( 'should roll back singleton and request cache + __webergencyOnInitDone when onInit() throws', async () =>
        {
            const registry = new ApplicationRegistry();
            let singletonAttempts = 0;

            class FlakySingleton
            {
                async onInit()
                {
                    singletonAttempts++;

                    if( singletonAttempts === 1 ){ throw new Error( 'init-boom' ) }
                }
            }

            let reqAttempts = 0;

            class FlakyRequest
            {
                static __scope__ = Scope.REQUEST;

                async onInit()
                {
                    reqAttempts++;

                    if( reqAttempts === 1 ){ throw new Error( 'req-init-boom' ) }
                }
            }

            registry.registerProvider( 'FlakySingleton', FlakySingleton );
            registry.registerProvider( 'FlakyRequest', FlakyRequest );

            await expect( registry.resolve( 'FlakySingleton' )).rejects.toThrow( 'init-boom' );
            const s = await registry.resolve( 'FlakySingleton' );
            expect( s ).toBeInstanceOf( FlakySingleton );
            expect( singletonAttempts ).toBe( 2 );

            const reqCtx: any = { request : new ServerRequest( new Request( 'http://localhost/' )), metadata : {}, registry };
            await RequestContextStore.run( reqCtx, async () =>
            {
                await expect( registry.resolve( 'FlakyRequest' )).rejects.toThrow( 'req-init-boom' );
                const r = await registry.resolve( 'FlakyRequest' );
                expect( r ).toBeInstanceOf( FlakyRequest );
                expect( reqAttempts ).toBe( 2 );
            });
        });

        it( 'should isolate onDestroy failures in destroyAll() and guard idempotency with __webergencyOnDestroyDone', async () =>
        {
            const registry = new ApplicationRegistry();
            const consoleSpy = vi.spyOn( console, 'error' ).mockImplementation(() => {});
            const destroyed: string[] = [];

            class FirstSvc
            {
                onDestroy(){ destroyed.push( 'first' ) }
            }
            class BrokenSvc
            {
                onDestroy()
                {
                    destroyed.push( 'broken' );
                    throw new Error( 'destroy-crash' );
                }
            }
            class ThirdSvc
            {
                onDestroy(){ destroyed.push( 'third' ) }
            }

            registry.registerProvider( 'FirstSvc', FirstSvc );
            registry.registerProvider( 'BrokenSvc', BrokenSvc );
            registry.registerProvider( 'ThirdSvc', ThirdSvc );
            await registry.resolveAll();

            await registry.destroyAll();
            expect( destroyed ).toEqual([ 'third', 'broken', 'first' ]);
            expect( consoleSpy ).toHaveBeenCalled();

            // Second destroyAll must be a no-op (idempotent)
            await registry.destroyAll();
            expect( destroyed ).toEqual([ 'third', 'broken', 'first' ]);
        });

        it( 'should clean up partial Scope.REQUEST instances when controller or interceptor resolution throws', async () =>
        {
            const server = new Server({ port : 0, signals : false });
            let depDestroyed = false;

            class ReqDep
            {
                static __scope__ = Scope.REQUEST;
                onDestroy(){ depDestroyed = true }
            }

            class FailingInterceptor
            {
                static __scope__ = Scope.REQUEST;
                static __injections__ = { constructorDeps : ['ReqDep'] };
                constructor( _dep: ReqDep ){}
                onInit(){ throw new Error( 'interceptor-init-fail' ) }
                async intercept( _r: any, next: () => Promise<any> ){ return await next() }
            }

            server.registry.registerProvider( 'ReqDep', ReqDep );
            server.registry.registerInterceptor( 'FailingInterceptor', FailingInterceptor );
            server.registry.registerController( 'Ctrl', { ok : () => 'ok' });
            registerEndpoint( server, {
                controller   : 'Ctrl',
                methodName   : 'ok',
                httpMethod   : 'GET',
                path         : '/fail-int',
                interceptors : ['FailingInterceptor']
            });

            const res = await server.fetch( new Request( 'http://localhost/fail-int' ));
            expect( res.status ).toBe( 500 );
            expect( depDestroyed ).toBe( true );
        });

        it( 'should not retain TRANSIENT instances without onDestroy in ephemeralInstances', async () =>
        {
            const registry = new ApplicationRegistry();

            class PlainTransient
            {
                static __scope__ = Scope.TRANSIENT;
            }
            class DestroyableTransient
            {
                static __scope__ = Scope.TRANSIENT;
                destroyed = false;
                onDestroy(){ this.destroyed = true }
            }

            registry.registerProvider( 'PlainTransient', PlainTransient );
            registry.registerProvider( 'DestroyableTransient', DestroyableTransient );

            for( let i = 0; i < 50; i++ )
            {
                await registry.resolve( 'PlainTransient' );
            }

            expect( registry.ephemeralInstances.size ).toBe( 0 );

            const d = await registry.resolve( 'DestroyableTransient' );
            expect( registry.ephemeralInstances.size ).toBe( 1 );
            await registry.destroyAll();
            expect( d.destroyed ).toBe( true );
            expect( registry.ephemeralInstances.size ).toBe( 0 );
        });

        it( 'should not pin the first RPC call ServerRequest or payload via rpcRequestTemplateCache', async () =>
        {
            const registry = new ApplicationRegistry();
            let firstSreq: ServerRequest | undefined;
            let secondSreq: ServerRequest | undefined;

            registry.registerController( 'RpcLeakCtrl', {
                echo : ( req: ServerRequest, body: any ) =>
                {
                    if( !firstSreq ){ firstSreq = req }
                    else { secondSreq = req }

                    return body;
                }
            });

            const ep = {
                controller   : 'RpcLeakCtrl',
                methodName   : 'echo',
                httpMethod   : 'RPC' as const,
                path         : 'rpc.leak.test',
                guards       : [],
                interceptors : [],
                meta         : {},
                params       : [
                    { source : 'Request' as const },
                    { source : 'Body' as const }
                ]
            };

            const r1 = await runWithRegistry( registry, () => RequestProcessor.executeRpc( ep, { n : 1 }));
            const r2 = await runWithRegistry( registry, () => RequestProcessor.executeRpc( ep, { n : 2 }));

            expect( r1 ).toEqual({ n : 1 });
            expect( r2 ).toEqual({ n : 2 });
            expect( firstSreq ).not.toBe( secondSreq );
            expect( firstSreq?.cachedBody ).toEqual({ n : 1 });
            expect( secondSreq?.cachedBody ).toEqual({ n : 2 });
        });

        it( 'should support globalThis Symbol.for stores and cross-realm Symbol.hasInstance brands', () =>
        {
            expect(( globalThis as any )[Symbol.for( 'webergency.server.requestContextStorage' )]).toBeDefined();
            expect(( globalThis as any )[Symbol.for( 'webergency.server.registryStorage' )]).toBeDefined();
            expect(( globalThis as any )[Symbol.for( 'webergency.server.directResponseBodies' )]).toBeDefined();
            expect(( globalThis as any )[WEBERGENCY_BRANCH_SERIALIZERS]).toBe( getBranchSerializers());

            const fakeReq = { [Symbol.for( 'webergency.server.ServerRequest' )] : true };
            const fakeRes = { [Symbol.for( 'webergency.server.ServerResponse' )] : true };
            const fakeSeo = { [Symbol.for( 'webergency.server.SeoFallthrough' )] : true };
            const fakeFwd = { [Symbol.for( 'webergency.server.ForwardIntent' )] : true };

            expect( fakeReq instanceof ServerRequest ).toBe( true );
            expect( fakeRes instanceof ServerResponse ).toBe( true );
            expect( fakeSeo instanceof SeoFallthrough ).toBe( true );
            expect( fakeFwd instanceof ForwardIntent ).toBe( true );

            class CustomResponse extends ServerResponse {}
            expect( new ServerResponse() instanceof CustomResponse ).toBe( false );
            expect( new CustomResponse() instanceof ServerResponse ).toBe( true );

            const r = new Response( 'hi' );
            tagDirectResponse( r, 'hi' );
            expect( getDirectResponseBody( r )).toBe( 'hi' );

            const reg = new ApplicationRegistry();
            runWithRegistry( reg, () =>
            {
                expect( getRegistry()).toBe( reg );
            });
        });

        it( 'should share Server.shutdown() promise, honor shutdownTimeout: 0, drain without 100ms polling, guard start(), and handle throw null/undefined', async () =>
        {
            let releaseReq!: () => void;
            let entered!: () => void;
            const enteredP = new Promise<void>( r => { entered = r });

            const server = new Server({ port : 0, shutdownTimeout : 5000, signals : false, logs : true, logger : { info(){}, warn(){}, error(){}, debug(){} } });
            server.registry.registerController( 'LifeCtrl', {
                slow : async () =>
                {
                    entered();
                    await new Promise<void>( r => { releaseReq = r });

                    return 'done';
                },
                throwNull : () =>
                {
                    throw null;
                },
                throwUndef : () =>
                {
                    throw undefined;
                }
            });
            registerEndpoint( server, { controller : 'LifeCtrl', methodName : 'slow', httpMethod : 'GET', path : '/slow' });
            registerEndpoint( server, { controller : 'LifeCtrl', methodName : 'throwNull', httpMethod : 'GET', path : '/null' });
            registerEndpoint( server, { controller : 'LifeCtrl', methodName : 'throwUndef', httpMethod : 'GET', path : '/undef' });

            // throw null / undefined should return 500 cleanly without crashing logger
            expect(( await server.fetch( new Request( 'http://localhost/null' ))).status ).toBe( 500 );
            expect(( await server.fetch( new Request( 'http://localhost/undef' ))).status ).toBe( 500 );

            // Concurrent shutdown + event-driven drain (< 60ms instead of 100ms poll)
            const inFlight = server.fetch( new Request( 'http://localhost/slow' ));
            await enteredP;

            let shutdownDoneCount = 0;
            const p1 = server.shutdown().then(() => { shutdownDoneCount++ });
            const p2 = server.shutdown().then(() => { shutdownDoneCount++ });

            // Neither should have resolved while request is in flight
            await new Promise( r => setTimeout( r, 10 ));
            expect( shutdownDoneCount ).toBe( 0 );

            const t0 = Date.now();
            releaseReq();
            await Promise.all([ inFlight, p1, p2 ]);
            const drainElapsed = Date.now() - t0;
            expect( shutdownDoneCount ).toBe( 2 );
            expect( drainElapsed ).toBeLessThan( 80 );

            // shutdownTimeout: 0 must not fall back to 10000ms
            const server0 = new Server({ port : 0, shutdownTimeout : 0, signals : false });
            let release0!: () => void;
            let entered0!: () => void;
            const entered0P = new Promise<void>( r => { entered0 = r });
            server0.registry.registerController( 'ZeroCtrl', {
                hang : async () =>
                {
                    entered0();
                    await new Promise<void>( r => { release0 = r });

                    return 'ok';
                }
            });
            registerEndpoint( server0, { controller : 'ZeroCtrl', methodName : 'hang', httpMethod : 'GET', path : '/hang' });
            const hangReq = server0.fetch( new Request( 'http://localhost/hang' ));
            await entered0P;
            const tZero = Date.now();
            await server0.shutdown();
            expect( Date.now() - tZero ).toBeLessThan( 100 );
            release0();
            await hangReq;

            // start() re-entry guard
            const serverStart = new Server({ port : 0, host : '127.0.0.1', signals : false });
            try
            {
                await Promise.all([ serverStart.start(), serverStart.start() ]);
                const firstNodeServer = serverStart.nodeServer;
                await serverStart.start();
                expect( serverStart.nodeServer ).toBe( firstNodeServer );
            }
            finally
            {
                await serverStart.shutdown();
            }
        });
    });

    describe( '4. Security gates, routing, forward(), WS headers & ServerRequest', () =>
    {
        it( 'should enforce allowedHosts and rateLimit on 404, 405, and OPTIONS using normalized "*" bucket', async () =>
        {
            const server = new Server({
                port     : 0,
                signals  : false,
                cors     : { origin : 'https://app.example.com' },
                security : {
                    allowedHosts : ['api.example.com'],
                    rateLimit    : { max : 2, window : '1m' }
                }
            });
            server.registry.registerController( 'GateCtrl', {
                getOnly : () => 'ok'
            });
            registerEndpoint( server, {
                controller : 'GateCtrl',
                methodName : 'getOnly',
                httpMethod : 'GET',
                path       : '/only-get'
            });

            // Disallowed host rejected on 404, 405, and non-preflight OPTIONS
            expect(( await server.fetch( new Request( 'http://api.example.com/missing', { headers : { host : 'evil.com' } }))).status ).toBe( 403 );
            expect(( await server.fetch( new Request( 'http://api.example.com/only-get', { method : 'POST', headers : { host : 'evil.com' } }))).status ).toBe( 403 );
            expect(( await server.fetch( new Request( 'http://api.example.com/only-get', { method : 'OPTIONS', headers : { host : 'evil.com' } }))).status ).toBe( 403 );

            // Distinct random 404 paths share the normalized '*' bucket -> 3rd request hits 429
            expect(( await server.fetch( new Request( 'http://api.example.com/miss-1', { headers : { host : 'api.example.com' } }))).status ).toBe( 404 );
            expect(( await server.fetch( new Request( 'http://api.example.com/miss-2', { headers : { host : 'api.example.com' } }))).status ).toBe( 404 );
            expect(( await server.fetch( new Request( 'http://api.example.com/miss-3', { headers : { host : 'api.example.com' } }))).status ).toBe( 429 );

            // Preflight OPTIONS also enforces rateLimit
            const optReq = () => new Request( 'http://api.example.com/only-get', {
                method  : 'OPTIONS',
                headers : {
                    host                            : 'api.example.com',
                    origin                          : 'https://app.example.com',
                    'access-control-request-method' : 'GET'
                }
            });
            expect(( await server.fetch( optReq())).status ).toBe( 204 );
            expect(( await server.fetch( optReq())).status ).toBe( 204 );
            expect(( await server.fetch( optReq())).status ).toBe( 429 );
        });

        it( 'should apply target route CORS and security headers after internal forward()', async () =>
        {
            const server = new Server({ port : 0, signals : false });
            server.registry.registerController( 'FwdCtrl', {
                origin : ( res: ServerResponse ) => res.forward({ method : 'GET', path : '/target' }),
                target : () => ({ forwarded : true })
            });
            registerEndpoint( server, {
                controller : 'FwdCtrl',
                methodName : 'origin',
                httpMethod : 'GET',
                path       : '/origin',
                cors       : { origin : 'https://origin-only.test' },
                security   : { frameguard : 'sameorigin' },
                params     : [{ source : 'Response' }]
            });
            registerEndpoint( server, {
                controller : 'FwdCtrl',
                methodName : 'target',
                httpMethod : 'GET',
                path       : '/target',
                internal   : true,
                cors       : { origin : 'https://target-only.test' },
                security   : { frameguard : 'deny', noSniff : true }
            });

            const res = await server.fetch( new Request( 'http://localhost/origin', {
                headers : { origin : 'https://target-only.test' }
            }));

            expect( res.status ).toBe( 200 );
            expect( await res.json()).toEqual({ forwarded : true });
            expect( res.headers.get( 'access-control-allow-origin' )).toBe( 'https://target-only.test' );
            expect( res.headers.get( 'x-frame-options' )).toBe( 'DENY' );
            expect( res.headers.get( 'x-content-type-options' )).toBe( 'nosniff' );
        });

        it( 'should align Router.lookup and Router.match HEAD precedence and support HEAD /health & /ready', async () =>
        {
            const router = new Router();
            const dynHead: any = { controller : 'C', methodName : 'dynHead', httpMethod : 'HEAD', path : '/items/:id', params : [], guards : [], interceptors : [], meta : {} };
            const staticGet: any = { controller : 'C', methodName : 'staticGet', httpMethod : 'GET', path : '/items/special', params : [], guards : [], interceptors : [], meta : {} };
            router.add( dynHead );
            router.add( staticGet );

            const viaLookup = router.lookup( 'HEAD', '/items/special' ).match?.metadata.methodName;
            const viaMatch = router.match( 'HEAD', '/items/special' )?.metadata.methodName;
            expect( viaLookup ).toBe( 'staticGet' );
            expect( viaMatch ).toBe( 'staticGet' );

            const server = new Server({ port : 0, health : true, signals : false });
            const h = await server.fetch( new Request( 'http://localhost/health', { method : 'HEAD' }));
            const r = await server.fetch( new Request( 'http://localhost/ready', { method : 'HEAD' }));
            expect( h.status ).toBe( 200 );
            expect( await h.text()).toBe( '' );
            expect( r.status ).toBe( 200 );
            expect( await r.text()).toBe( '' );
        });

        it( 'should require Connection: upgrade in Server WS detection and Sec-WebSocket-Version: 13 in NodeAdapter', async () =>
        {
            const server = new Server({ port : 0, signals : false });
            server.registry.registerController( 'DualCtrl', {
                httpGet : () => 'http-ok',
                ws      : () => {}
            });
            registerEndpoint( server, { controller : 'DualCtrl', methodName : 'httpGet', httpMethod : 'GET', path : '/dual' });
            registerEndpoint( server, { controller : 'DualCtrl', methodName : 'ws', httpMethod : 'WS', path : '/dual' });

            // Upgrade: websocket WITHOUT Connection: upgrade must hit GET route, not WS
            const plainGet = await server.fetch( new Request( 'http://localhost/dual', {
                headers : { upgrade : 'websocket' }
            }));
            expect( plainGet.status ).toBe( 200 );
            expect( await plainGet.text()).toBe( 'http-ok' );

            // NodeAdapter.upgrade without Sec-WebSocket-Version returns 426
            const adapter = new NodeAdapter();
            const req: any = new Request( 'http://localhost/dual', {
                headers : { 'sec-websocket-key' : 'dGhlIHNhbXBsZSBub25jZQ==' }
            });
            req.nodeSocket = { write : vi.fn(), end : vi.fn(), destroy : vi.fn() };
            const res = await adapter.upgrade( req, { meta : {} }, {});
            expect( res.status ).toBe( 426 );
            expect( res.headers.get( 'sec-websocket-version' )).toBe( '13' );
        });

        it( 'should use null-prototype header maps, avoid double JSON.parse on sniffing, and pass lazy signal to multipart', async () =>
        {
            const req = new Request( 'http://localhost/test', {
                method  : 'POST',
                headers : { 'x-custom' : '1' },
                body    : new TextEncoder().encode( '{"hello":"world"}' )
            });
            const sreq = new ServerRequest( req );

            expect( Object.getPrototypeOf( sreq.headers )).toBeNull();
            expect( sreq.headers['x-custom']).toBe( '1' );

            // Sniffing content-type-less JSON should NOT call JSON.parse inside tryGetWireText
            const parseSpy = vi.spyOn( JSON, 'parse' );
            const wire = await sreq.tryGetWireText();
            expect( wire ).toEqual({ kind : 'json', text : '{"hello":"world"}' });
            expect( parseSpy ).not.toHaveBeenCalled();

            // Lazy disconnect signal getter is passed to multipart()
            const ac = new AbortController();
            ac.abort();
            const rawMpReq: any = new Request( 'http://localhost/upload', {
                method  : 'POST',
                headers : { 'content-type' : 'multipart/form-data; boundary=----abc' },
                body    : '------abc\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n------abc--\r\n'
            });
            let getterCalled = false;
            rawMpReq.__getDisconnectSignal = () =>
            {
                getterCalled = true;

                return ac.signal;
            };
            const mpSreq = new ServerRequest( rawMpReq );
            await expect( mpSreq.multipart()).rejects.toThrow();
            expect( getterCalled ).toBe( true );
        });
    });

    describe( '5. WebSockets & Microservice hardening', () =>
    {
        it( 'should guard NodeServerWebSocket closed data, flush Close frame before destroy, and enforce maxBackpressure', async () =>
        {
            const adapter = new NodeAdapter();
            const sock = new EventEmitter() as any;
            sock.write = vi.fn(() => true );
            sock.end = vi.fn(( cb?: () => void ) => { cb?.() });
            sock.destroy = vi.fn();
            sock.removeAllListeners = vi.fn();
            sock.setTimeout = vi.fn();
            sock.setNoDelay = vi.fn();
            sock.writable = true;
            sock.destroyed = false;
            sock.writableLength = 0;

            let conn: any;
            vi.spyOn( RequestProcessor, 'runWs' ).mockImplementation(( _m, c ) => { conn = c });

            const req: any = new Request( 'http://localhost/ws', {
                headers : { 'sec-websocket-key' : 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version' : '13' }
            });
            req.nodeSocket = sock;
            req.nodeHead = Buffer.alloc( 0 );

            await adapter.upgrade( req, { meta : { wsOptions : { maxBackpressure : 100 } } }, {});

            const messages: any[] = [];
            conn.on( 'message', ( m: any ) => messages.push( m ));

            // Exceeding maxBackpressure closes with 1008
            let closeCode: number | undefined;
            conn.on( 'close', ( code: number ) => { closeCode = code });
            sock.writableLength = 200;
            conn.send( 'too-much' );

            expect( closeCode ).toBe( 1008 );
            expect( sock.end ).toHaveBeenCalled();

            // Data arriving after close is ignored
            sock.emit( 'data', Buffer.from([ 0x81, 0x82, 0, 0, 0, 0, 0x68, 0x69 ]));
            expect( messages ).toEqual([]);
        });

        it( 'should buffer early WS messages in BunAdapter & DenoAdapter and stop Deno pending writes after close', async () =>
        {
            // DenoAdapter test
            let denoSocket: any;
            const denoClose = vi.fn();
            const denoSend = vi.fn();
            ( globalThis as any ).Deno = {
                upgradeWebSocket : () =>
                {
                    const listeners = new Map<string, Function[]>();
                    denoSocket = {
                        readyState       : 0,
                        binaryType       : 'blob',
                        send             : denoSend,
                        close            : denoClose,
                        addEventListener : ( ev: string, fn: Function ) =>
                        {
                            const arr = listeners.get( ev ) ?? [];
                            arr.push( fn );
                            listeners.set( ev, arr );
                        },
                        emit : ( ev: string, arg: any ) =>
                        {
                            for( const fn of listeners.get( ev ) ?? []){ fn( arg ) }
                        }
                    };

                    return { socket : denoSocket, response : new Response( null, { status : 200 }) };
                }
            };

            let capturedDenoWs: any;
            vi.spyOn( RequestProcessor, 'runWs' ).mockImplementation(( _m, conn ) => { capturedDenoWs = conn });

            const denoAdapter = new DenoAdapter();
            await denoAdapter.upgrade( new Request( 'http://localhost/ws' ), { meta : {} }, {});
            denoSocket.emit( 'open', {});
            // Early message arrives before handler registers on('message')
            denoSocket.emit( 'message', { data : 'early-deno' });

            const denoMsgs: any[] = [];
            capturedDenoWs.on( 'message', ( m: any ) => denoMsgs.push( m ));
            capturedDenoWs.flushBufferedMessages();
            expect( denoMsgs ).toEqual([ 'early-deno' ]);

            // send() after close() must NOT queue into pending
            capturedDenoWs.close( 1000, 'bye' );
            capturedDenoWs.send( 'after-close' );
            expect(( capturedDenoWs as any ).pending ).toEqual([]);
            delete ( globalThis as any ).Deno;

            // BunAdapter early message buffering
            let bunWebsocketConfig: any;
            const serveMock = ( opts: any ) =>
            {
                bunWebsocketConfig = opts.websocket;

                return { stop : vi.fn() };
            };
            const hadBun = typeof ( globalThis as any ).Bun !== 'undefined';
            const serveSpy = hadBun
                ? vi.spyOn(( globalThis as any ).Bun, 'serve' ).mockImplementation( serveMock as any )
                : undefined;

            if( !hadBun )
            {
                ( globalThis as any ).Bun = { serve : serveMock };
            }

            try
            {
                const registry = new ApplicationRegistry();
                registry.registerEndpoint({
                    controller   : 'WsC',
                    methodName   : 'ws',
                    httpMethod   : 'WS',
                    path         : '/ws',
                    params       : [],
                    guards       : [],
                    interceptors : [],
                    meta         : {}
                });
                let capturedBunWs: any;
                vi.spyOn( RequestProcessor, 'runWs' ).mockImplementation(( _m, conn ) => { capturedBunWs = conn });

                const bunAdapter = new BunAdapter();
                await runWithRegistry( registry, () => bunAdapter.listen( 0, async () => new Response( 'ok' )));

                const fakeBunWs = {
                    data : {
                        metadata : { meta : {} },
                        params   : {},
                        query    : {},
                        headers  : new Headers(),
                        request  : new Request( 'http://localhost/ws' ),
                        emitter  : new EventEmitter()
                    },
                    send  : vi.fn(),
                    close : vi.fn(),
                    ping  : vi.fn()
                };
                bunWebsocketConfig.open( fakeBunWs );
                bunWebsocketConfig.message( fakeBunWs, 'early-bun' );

                const bunMsgs: any[] = [];
                capturedBunWs.on( 'message', ( m: any ) => bunMsgs.push( m ));
                capturedBunWs.flushBufferedMessages();
                expect( bunMsgs ).toEqual([ 'early-bun' ]);
            }
            finally
            {
                serveSpy?.mockRestore();

                if( !hadBun )
                {
                    delete ( globalThis as any ).Bun;
                }
            }
        });

        it( 'should clean up WS requestInstances if socket closes during async setup and handle throw null in executeWs', async () =>
        {
            const registry = new ApplicationRegistry();
            let destroyed = false;

            class WsReqDep
            {
                static __scope__ = Scope.REQUEST;
                onDestroy(){ destroyed = true }
            }

            const wsEmitter = new EventEmitter();
            const ws = {
                on    : ( ev: string, fn: any ) => wsEmitter.on( ev, fn ),
                off   : ( ev: string, fn: any ) => wsEmitter.off( ev, fn ),
                close : vi.fn(),
                send  : vi.fn()
            };

            registry.registerProvider( 'WsReqDep', WsReqDep );
            registry.registerController( 'WsCtrl', {
                handle : async () =>
                {
                    await registry.resolve( 'WsReqDep' );
                    // Socket closes mid-setup BEFORE chain() resolves
                    wsEmitter.emit( 'close', 1001, 'gone' );
                },
                throwNull : () =>
                {
                    throw null;
                }
            });

            const ep = {
                controller   : 'WsCtrl',
                methodName   : 'handle',
                httpMethod   : 'WS' as const,
                path         : '/ws-close-setup',
                params       : [],
                guards       : [],
                interceptors : [],
                meta         : {}
            };

            await runWithRegistry( registry, () => RequestProcessor.executeWs( ep, ws, new Request( 'http://localhost/ws-close-setup' )));
            expect( destroyed ).toBe( true );

            const nullEp = { ...ep, methodName : 'throwNull', path : '/ws-null' };
            await runWithRegistry( registry, () => RequestProcessor.executeWs( nullEp, ws, new Request( 'http://localhost/ws-null' )));
            expect( ws.close ).toHaveBeenCalledWith( 4001, 'Internal WS Handler Error' );
        });

        it( 'should preserve 4xx status without .data in Microservice and handle throw null', async () =>
        {
            const port = 43210 + Math.floor( Math.random() * 1000 );
            const adapter = new TcpMessageAdapter({ port, host : '127.0.0.1' });
            const ms = new Microservice( adapter, { exposeErrors : false });

            ms.registry.registerController( 'ErrRpcCtrl', {
                badReq    : () => { throw new BadRequestError( 'Invalid order ID' ) },
                throwNull : () => { throw null }
            });
            ms.registry.registerEndpoint({
                controller   : 'ErrRpcCtrl',
                methodName   : 'badReq',
                httpMethod   : 'RPC',
                path         : 'order.bad',
                params       : [],
                guards       : [],
                interceptors : [],
                meta         : {}
            });
            ms.registry.registerEndpoint({
                controller   : 'ErrRpcCtrl',
                methodName   : 'throwNull',
                httpMethod   : 'RPC',
                path         : 'order.null',
                params       : [],
                guards       : [],
                interceptors : [],
                meta         : {}
            });

            await ms.start();
            const client = new TcpClient({ port, host : '127.0.0.1' });

            try
            {
                await expect( client.send( 'order.bad', {})).rejects.toThrow( 'Invalid order ID' );
                await expect( client.send( 'order.null', {})).rejects.toThrow( 'Internal server error' );
            }
            finally
            {
                client.close();
                await ms.shutdown();
            }
        });

        it( 'should enforce maxConcurrentPerSocket across batched lines, maxConnections, and idleTimeout in TcpMessageAdapter', async () =>
        {
            const port = 44210 + Math.floor( Math.random() * 1000 );
            let inFlight = 0;
            let maxObserved = 0;
            const adapter = new TcpMessageAdapter({
                port,
                host                   : '127.0.0.1',
                maxConcurrentPerSocket : 2,
                maxConnections         : 1,
                idleTimeout            : 80
            });

            await adapter.listen( async ( _pattern, payload ) =>
            {
                inFlight++;

                if( inFlight > maxObserved ){ maxObserved = inFlight }

                await new Promise( r => setTimeout( r, 15 ));
                inFlight--;

                return payload;
            });

            try
            {
                // Send 6 NDJSON lines in a single TCP write
                const sock = net.connect( port, '127.0.0.1' );
                await new Promise<void>( r => sock.once( 'connect', r ));

                // Second connection should be rejected by maxConnections: 1
                const sock2Closed = new Promise<boolean>(( resolve ) =>
                {
                    const s2 = net.connect( port, '127.0.0.1' );
                    s2.on( 'close', () => resolve( true ));
                    s2.on( 'error', () => resolve( true ));
                });

                let batch = '';

                for( let i = 1; i <= 6; i++ )
                {
                    batch += JSON.stringify({ id : i, pattern : 'batch', payload : i }) + '\n';
                }

                const replies: any[] = [];
                const allReplied = new Promise<void>(( resolve ) =>
                {
                    const framer = new NdjsonLineFramer();
                    sock.on( 'data', ( chunk ) =>
                    {
                        for( const line of framer.push( chunk ).lines )
                        {
                            replies.push( JSON.parse( line ));

                            if( replies.length === 6 ){ resolve() }
                        }
                    });
                });

                sock.write( batch );
                await allReplied;

                expect( maxObserved ).toBeLessThanOrEqual( 2 );
                expect( replies ).toHaveLength( 6 );
                expect( await sock2Closed ).toBe( true );

                // Idle timeout should destroy idle socket
                const idleClosed = new Promise<boolean>( r => sock.once( 'close', () => r( true )));
                expect( await idleClosed ).toBe( true );
            }
            finally
            {
                await adapter.close();
            }
        });

        it( 'should enforce UTF-8 byte cap in NdjsonLineFramer pre-check and slice multiple lines via cursor', () =>
        {
            const framer = new NdjsonLineFramer( 10 );

            // 4 CJK chars = 12 UTF-8 bytes (> 10), even though string.length === 4 (< 10)
            const overStr = framer.push( '你好世界' );
            expect( overStr.oversized ).toBe( true );

            // Buffer chunk split across 2 chunks: 3 CJK chars (9 bytes) + 1 CJK char (3 bytes) = 12 bytes
            expect( framer.push( Buffer.from( '你好世', 'utf8' )).oversized ).toBe( false );
            expect( framer.push( Buffer.from( '界\n', 'utf8' )).oversized ).toBe( true );

            // Cursor-based multi-line slicing
            const framer2 = new NdjsonLineFramer( 64 );
            const res = framer2.push( '{"a":1}\n{"b":2}\n{"c":' );
            expect( res.oversized ).toBe( false );
            expect( res.lines ).toEqual([ '{"a":1}', '{"b":2}' ]);
            const res2 = framer2.push( '3}\n' );
            expect( res2.lines ).toEqual([ '{"c":3}' ]);
        });
    });

    describe( '6. typechecker@0.12.0 runtime integration', () =>
    {
        it( 'should default @Headers and @Cookies validation to strip and run native from:headers parsers', async () =>
        {
            const server = new Server({ port : 0, signals : false });

            // 1. Native from:'headers' parser for @Headers
            const headersParser = ( raw: unknown ) =>
            {
                const obj = parseHeaders( raw );

                if( typeof obj['x-api-key'] !== 'string' )
                {
                    throw new ParseError( 'x-api-key', 'Type<string>' );
                }

                return { apiKey : obj['x-api-key'] };
            };

            // 2. Validator-only @Headers and @Cookies
            const headersAllowed = new Set(['x-tenant']);
            const cookiesAllowed = new Set(['session']);
            const headersValidator = ( v: any, path: string, ctx: any ) =>
            {
                const obj = vObject( v, path, ctx, headersAllowed );
                const out = vObjectShell( obj, ctx, true );
                vProps( obj, out, path, ctx, [[ 'x-tenant', false, vString ]]);

                return out;
            };
            const cookiesValidator = ( v: any, path: string, ctx: any ) =>
            {
                const obj = vObject( v, path, ctx, cookiesAllowed );
                const out = vObjectShell( obj, ctx, true );
                vProps( obj, out, path, ctx, [[ 'session', false, vString ]]);

                return out;
            };

            server.registry.registerController( 'HdrCookieCtrl', {
                parsed : ( h: any ) => h,
                legacy : ( h: any, c: any ) => ({ h, c })
            });
            registerEndpoint( server, {
                controller : 'HdrCookieCtrl',
                methodName : 'parsed',
                httpMethod : 'GET',
                path       : '/hdr-parsed',
                params     : [{ source : 'Headers', parser : headersParser }]
            });
            registerEndpoint( server, {
                controller : 'HdrCookieCtrl',
                methodName : 'legacy',
                httpMethod : 'GET',
                path       : '/hdr-legacy',
                params     : [
                    { source : 'Headers', validator : headersValidator },
                    { source : 'Cookies', validator : cookiesValidator }
                ]
            });

            const r1 = await server.fetch( new Request( 'http://localhost/hdr-parsed', {
                headers : { 'x-api-key' : 'k123', 'user-agent' : 'vitest', host : 'localhost' }
            }));
            expect( r1.status ).toBe( 200 );
            expect( await r1.json()).toEqual({ apiKey : 'k123' });

            const r2 = await server.fetch( new Request( 'http://localhost/hdr-legacy', {
                headers : {
                    'x-tenant'   : 'acme',
                    'user-agent' : 'vitest',
                    cookie       : 'session=abc; extra=ignored'
                }
            }));
            expect( r2.status ).toBe( 200 );
            expect( await r2.json()).toEqual({
                h : { 'x-tenant' : 'acme' },
                c : { session : 'abc' }
            });
        });

        it( 'should format 400 validation errors via ServerOptions.validationErrorFormat (flat, zod, standard)', async () =>
        {
            const makeServer = ( validationErrorFormat: 'default' | 'flat' | 'zod' | 'standard' ) =>
            {
                const server = new Server({ port : 0, signals : false, validationErrorFormat });
                const allowed = new Set(['age']);
                const bodyValidator = ( v: any, path: string, ctx: any ) =>
                {
                    const obj = vObject( v, path, ctx, allowed );
                    vProps( v, obj, path, ctx, [[ 'age', false, vNumber ]]);

                    return obj;
                };
                server.registry.registerController( 'FmtCtrl', {
                    create : ( b: any ) => b
                });
                registerEndpoint( server, {
                    controller : 'FmtCtrl',
                    methodName : 'create',
                    httpMethod : 'POST',
                    path       : '/fmt',
                    params     : [{ source : 'Body', validator : bodyValidator }]
                });

                return server;
            };

            const badReq = () => new Request( 'http://localhost/fmt', {
                method  : 'POST',
                headers : { 'content-type' : 'application/json' },
                body    : JSON.stringify({ age : 'not-a-number' })
            });

            const flatBody = await ( await makeServer( 'flat' ).fetch( badReq())).json();
            expect( flatBody.errors ).toEqual({ 'body.age' : ['Type<number>'] });

            const zodBody = await ( await makeServer( 'zod' ).fetch( badReq())).json();
            expect( zodBody.errors[0]).toMatchObject({
                code    : 'invalid_type',
                path    : [ 'body', 'age' ],
                message : 'Type<number>'
            });

            const stdBody = await ( await makeServer( 'standard' ).fetch( badReq())).json();
            expect( stdBody.errors[0]).toEqual({
                path    : [ 'body', 'age' ],
                message : 'Type<number>'
            });
        });

        it( 'should support async custom validators via validateAsync and parseAsync on both sync fast path and async path', async () =>
        {
            const server = new Server({ port : 0, signals : false });

            const checkNotReserved = async ( value: string ): Promise<boolean> =>
            {
                await new Promise( r => setTimeout( r, 5 ));

                return value !== 'root';
            };

            // 1. Validator using async vCustom on sync fast-path (@Query)
            const asyncQueryValidator = ( v: any, path: string, ctx: any ) =>
                vCustom( vString( v, path, ctx ), path, ctx, checkNotReserved, 'username is reserved' );

            // 2. Parser using async vCustom on async @Body path
            const asyncBodyParser = ( raw: string ) =>
            {
                const parsed = parseJson( raw );
                const ctx = { success : true, errors : [] as any[], mode : 'strip' as const };
                vCustom( parsed.username, 'username', ctx, checkNotReserved, 'username is reserved' );

                if( !ctx.success )
                {
                    throw new ParseError( ctx.errors[0].path, ctx.errors[0].error );
                }

                return parsed;
            };

            server.registry.registerController( 'AsyncValCtrl', {
                checkQuery : ( name: string ) => ({ name }),
                checkBody  : ( body: any ) => body
            });
            registerEndpoint( server, {
                controller : 'AsyncValCtrl',
                methodName : 'checkQuery',
                httpMethod : 'GET',
                path       : '/async-query',
                params     : [{ source : 'Query', name : 'name', validator : asyncQueryValidator }]
            });
            registerEndpoint( server, {
                controller : 'AsyncValCtrl',
                methodName : 'checkBody',
                httpMethod : 'POST',
                path       : '/async-body',
                params     : [{ source : 'Body', parser : asyncBodyParser }]
            });

            const qOk = await server.fetch( new Request( 'http://localhost/async-query?name=alice' ));
            expect( qOk.status ).toBe( 200 );
            expect( await qOk.json()).toEqual({ name : 'alice' });

            const qBad = await server.fetch( new Request( 'http://localhost/async-query?name=root' ));
            expect( qBad.status ).toBe( 400 );

            const bOk = await server.fetch( new Request( 'http://localhost/async-body', {
                method  : 'POST',
                headers : { 'content-type' : 'application/json' },
                body    : JSON.stringify({ username : 'bob' })
            }));
            expect( bOk.status ).toBe( 200 );
            expect( await bOk.json()).toEqual({ username : 'bob' });

            const bBad = await server.fetch( new Request( 'http://localhost/async-body', {
                method  : 'POST',
                headers : { 'content-type' : 'application/json' },
                body    : JSON.stringify({ username : 'root' })
            }));
            expect( bBad.status ).toBe( 400 );
        });

        it( 'should re-export registerFormat from package entrypoint', () =>
        {
            registerFormat( 'webergency-test-code', /^WG-\d{3}$/ );

            try
            {
                expect( isFormatValid( 'WG-123', 'webergency-test-code' )).toBe( true );
                expect( isFormatValid( 'BAD-1', 'webergency-test-code' )).toBe( false );
            }
            finally
            {
                unregisterFormat( 'webergency-test-code' );
            }
        });

        it( 'should support bare @Controller without parentheses as well as @Controller(prefix | options)', () =>
        {
            @Controller
            class BareCtrl
            {
                ping(){ return 'pong' }
            }

            @Controller()
            class EmptyParensCtrl {}

            @Controller( '/api' )
            class PrefixCtrl {}

            @Controller({ path : '/v2', scope : Scope.REQUEST })
            class OptionsCtrl {}

            const bare = new BareCtrl();
            expect( bare ).toBeInstanceOf( BareCtrl );
            expect( bare.ping()).toBe( 'pong' );
            expect(( BareCtrl.prototype as any ).prefix ).toBe( '' );
            expect(( EmptyParensCtrl.prototype as any ).prefix ).toBe( '' );
            expect(( PrefixCtrl.prototype as any ).prefix ).toBe( '/api' );
            expect(( OptionsCtrl.prototype as any ).prefix ).toBe( '/v2' );
            expect(( OptionsCtrl as any ).__scope__ ).toBe( Scope.REQUEST );
        });
    });
});
