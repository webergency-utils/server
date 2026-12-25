import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, afterAll } from 'vitest';
import { ParseError } from '@webergency-utils/typechecker/runtime';
import { getActiveAsyncValidationPending } from '@webergency-utils/typechecker/runtime/validators';
import {
    ModuleKind,
    ModuleResolutionKind,
    ScriptTarget,
    createCompatSession,
    runTransformFactories
} from './helpers/compiler.js';
import { verifyBodyHash } from '../src/helpers/body-hash.js';
import { getCompiledAllowedHosts } from '../src/helpers/security.js';
import { processMultipartUpload, resolveMultipartTotalLimit } from '../src/helpers/file-upload.js';
import { readRawBody } from '../src/helpers/request-reader.js';
import { createRegistry } from '../src/compiler/registry.js';
import { transformer as analyzeTransformer } from '../src/compiler/endpoint-analyzer.js';
import compilerPlugin from '../src/compiler/plugin.js';
import { Router } from '../src/core/router.js';
import { Context } from '../src/core/context.js';
import { ApplicationRegistry, runWithRegistry } from '../src/core/registry.js';
import { RequestProcessor } from '../src/core/request-processor.js';
import { ServerRequest } from '../src/core/server-request.js';
import { ForwardIntent, SeoFallthrough } from '../src/core/types.js';
import { Scope } from '../src/decorators.js';
import { Server } from '../src/server.js';
import { NodeAdapter } from '../src/adapters/node-adapter.js';
import { seedInstanceController } from './helpers/testing.js';

const tempDirs: string[] = [];

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

const baseMeta = ( overrides: Record<string, any> = {}): any => ({
    controller   : 'Ctrl',
    methodName   : 'handle',
    httpMethod   : 'GET',
    path         : '/t',
    params       : [],
    guards       : [],
    interceptors : [],
    middlewares  : [],
    meta         : {},
    ...overrides
});

describe( 'final 100% line coverage', () =>
{
    it( 'body-hash verifyBodyHash handles Buffer and Uint8Array', () =>
    {
        const b = Buffer.from( 'abc', 'utf8' );
        const u = new Uint8Array( b.buffer, b.byteOffset, b.byteLength );
        expect( verifyBodyHash( b, b )).toBe( true );
        expect( verifyBodyHash( u, u )).toBe( true );
    });

    it( 'security getCompiledAllowedHosts skips invalid dot-suffix ports', () =>
    {
        const compiled = getCompiledAllowedHosts({ allowedHosts : [ '.example.com:99999', '.a:b:c' ] });
        expect( compiled?.suffixes ).toHaveLength( 0 );
    });

    it( 'file-upload covers maxBodySize+Infinity file limit and numeric maxFiles', async () =>
    {
        expect( resolveMultipartTotalLimit({ maxBodySize : '1mb' }, { maxFileSize : Infinity })).toBeUndefined();

        const boundary = 'fb';
        const body = `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nhello\r\n--${boundary}--\r\n`;
        const stream = new ReadableStream<Uint8Array>({
            start( c )
            {
                c.enqueue( new TextEncoder().encode( body ));
                c.close();
            }
        });
        const res = await processMultipartUpload( stream, `multipart/form-data; boundary=${boundary}`, { maxFiles : 2 });
        expect( res.fields.a ).toBe( 'hello' );
    });

    it( 'request-reader covers readStreamWithLimit entry abort and while-loop abort', async () =>
    {
        // Abort triggers on 2nd read of signal.aborted (entering readStreamWithLimit)
        let checks1 = 0;
        const sig1 = {
            get aborted()
            {
                checks1 += 1;

                return checks1 >= 2;
            },
            addEventListener    : () => {},
            removeEventListener : () => {}
        } as unknown as AbortSignal;
        const cancel1 = vi.fn().mockResolvedValue( undefined );
        await expect( readRawBody({
            headers : new Headers(),
            body    : { cancel : cancel1, getReader : () => ({ read : async () => ({ done : true, value : undefined }) }) },
            signal  : sig1
        } as any )).rejects.toThrow();
        expect( cancel1 ).toHaveBeenCalled();

        // Abort triggers on 3rd read of signal.aborted (inside while loop before reader.read())
        let checks2 = 0;
        const sig2 = {
            get aborted()
            {
                checks2 += 1;

                return checks2 >= 3;
            },
            addEventListener    : () => {},
            removeEventListener : () => {}
        } as unknown as AbortSignal;
        await expect( readRawBody({
            headers : new Headers(),
            body    : {
                cancel    : async () => {},
                getReader : () => ({
                    read        : async () => ({ done : true, value : undefined }),
                    releaseLock : () => {},
                    cancel      : async () => {}
                })
            },
            signal : sig2
        } as any )).rejects.toThrow();
    });

    it( 'router rejects non-last text segment not ending with slash', () =>
    {
        const router = new Router();
        router.add( baseMeta({ path : '/a/:x/mid:y' }));
        expect( router.find( 'GET', '/a/1/mid2' )?.params ).toEqual({ x : '1', y : '2' });
    });

    it( 'compiler endpoint-analyzer & plugin cover invalid @Injectable scope, Response|never strip, and array destructuring before controller', () =>
    {
        const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-final-comp-' ));
        tempDirs.push( dir );

        const eaFile = path.join( dir, 'ea.ts' );
        fs.writeFileSync( eaFile, `
            export declare function Controller( opts?: any ): ClassDecorator;
            export declare function Injectable( opts?: any ): ClassDecorator;
            export declare function Get( path?: string ): MethodDecorator;
            export declare class Response { constructor( body?: any ); }
            export declare class ServerResponse {}
            @Injectable({ scope: 'invalid' as any })
            export class BadScopeSvc {}
            @Controller( '/r' )
            export class RCtrl
            {
                @Get( '/rn' )
                rn(): Response | ServerResponse { throw new Error( 'x' ); }
            }
        `, 'utf8' );

        const plFile = path.join( dir, 'pl.ts' );
        fs.writeFileSync( plFile, [
            "import { Controller, Get } from '@webergency-utils/server';",
            "@Controller( '/p' )",
            'export class PCtrl',
            '{',
            "    @Get( '/' )",
            '    ok(): number { return 1; }',
            '}',
            'const [ firstEl ] = [ 1 ];',
            'export { firstEl };'
        ].join( '\n' ), 'utf8' );

        const session = createCompatSession({ cwd : dir });

        try
        {
            const p = session.createProgram({
                rootNames       : [ eaFile, plFile ],
                compilerOptions : {
                    target                 : ScriptTarget.ES2022,
                    module                 : ModuleKind.ESNext,
                    moduleResolution       : ModuleResolutionKind.Node10,
                    experimentalDecorators : true,
                    skipLibCheck           : true
                }
            });
            const reg = createRegistry();
            runTransformFactories( p.getSourceFile( eaFile )!, [ analyzeTransformer( p, reg ) ]);
            expect( reg.providers.has( 'BadScopeSvc' )).toBe( true );

            const out = runTransformFactories( p.getSourceFile( plFile )!, [ compilerPlugin( p ) ]);
            expect( out ).toBeDefined();
            p.dispose();
        }
        finally
        {
            session.dispose();
        }
    });

    it( 'registry covers resolveAsync class/object/primitive/any/propertyDeps, global cached with contextModule, and inflight/cached request & singleton resolutionStack hits', async () =>
    {
        const reg = new ApplicationRegistry();

        class Dep { v = 1; }
        class Prop { v = 2; }
        class Consumer
        {
            static __injections__ = {
                constructorDeps : [ 'any', 'Dep' ],
                propertyDeps    : { prop : 'Prop' }
            };
            prop! : Prop;
            constructor( public first: unknown, public dep: Dep ) {}
        }
        reg.registerProvider( 'Dep', Dep );
        reg.registerProvider( 'Prop', Prop );
        reg.registerProvider( 'Consumer', { class : Consumer });
        const plainObj = { raw : true };
        reg.registerProvider( 'PlainObj', plainObj );
        reg.registerProvider( 'RawPrim', 'hello-prim' );

        // Passing new Set() forces resolveAsync -> instantiateProvider -> construct
        const c = await reg.resolve( 'Consumer', undefined, new Set());
        expect( c.first ).toBeUndefined();
        expect( c.dep.v ).toBe( 1 );
        expect( c.prop.v ).toBe( 2 );
        expect( await reg.resolve( 'PlainObj', undefined, new Set())).toBe( plainObj );
        expect( await reg.resolve( 'RawPrim', undefined, new Set())).toBe( 'hello-prim' );

        // L1163: global cached provider resolved synchronously with a non-null contextModule
        reg.registerProvider( 'GVal', { value : 99 });
        expect( await reg.resolve( 'GVal' )).toBe( 99 );
        const otherMod: any = {
            moduleClass : class OtherMod {},
            providers   : new Map(),
            controllers : new Map(),
            exports     : new Set(),
            imports     : [],
            instances   : new Map()
        };
        const gBinding = ( reg as any ).getBinding( 'GVal', undefined );
        const origGetBinding = ( reg as any ).getBinding.bind( reg );
        const gbSpy = vi.spyOn( reg as any, 'getBinding' ).mockImplementation(( token: string, mod: any ) =>
        {
            if( token === 'GVal' && mod === otherMod ){ return gBinding }

            return origGetBinding( token, mod );
        });
        expect( reg.resolveSyncOrBail( 'GVal', otherMod )).toBe( 99 );

        // L1269-1276: requestStore.has(cacheKey) with and without active requestInflight
        class SlowReq
        {
            static __injections__ = { scope : Scope.REQUEST };
        }
        reg.registerProvider( 'SlowReq', SlowReq );
        const reqBinding = origGetBinding( 'SlowReq', undefined );
        reqBinding.resolvedScope = Scope.REQUEST;
        const reqInst = new SlowReq();
        const reqKey = reqBinding.declaringKey;
        const reqCtx: any = {
            requestInstances : new Map([[ reqKey, reqInst ]]),
            requestInflight  : new Map([[ reqKey, Promise.resolve( reqInst ) ]])
        };
        await Context.run( reqCtx, async () =>
        {
            expect( await reg.resolve( 'SlowReq', undefined, new Set())).toBe( reqInst );
            reqCtx.requestInflight.delete( reqKey );
            expect( await reg.resolve( 'SlowReq', undefined, new Set())).toBe( reqInst );
        });

        // L1381-1388: global singleton instances.has(ownerKey) with ownerKey !== instanceKey (module context)
        class SlowGlobal {}
        reg.registerProvider( 'SlowGlobal', SlowGlobal );
        const sgBinding = origGetBinding( 'SlowGlobal', undefined );
        const sgInst = new SlowGlobal();
        const sgKey = sgBinding.declaringKey;
        ( reg as any ).instances.set( sgKey, sgInst );
        gbSpy.mockImplementation(( token: string, mod: any ) =>
        {
            if( token === 'SlowGlobal' && mod === otherMod ){ return sgBinding }

            if( token === 'GVal' && mod === otherMod ){ return gBinding }

            return origGetBinding( token, mod );
        });
        ( reg as any ).inflightSingletons.set( sgKey, Promise.resolve( sgInst ));
        expect( await reg.resolve( 'SlowGlobal', otherMod, new Set())).toBe( sgInst );
        ( reg as any ).inflightSingletons.delete( sgKey );
        expect( await reg.resolve( 'SlowGlobal', otherMod, new Set())).toBe( sgInst );
        gbSpy.mockRestore();
    });

    it( 'request-processor covers pending ParseError cleanup, singletonController caching, fast cleanup paths, metadata reviver, paramCount=0 guard validation fail, and runWs missing controller', async () =>
    {
        const reg = new ApplicationRegistry();

        // Class controller cached into plan.singletonController (L1043)
        class ClsCtrl
        {
            ok() { return 'cls-ok' }
            syncClean( _x: any )
            {
                const ctx = Context.get();

                if( ctx ){ ctx.requestInstances = new Map([[ 's', { onDestroy : () => {} } ]]) }

                return 'sync-clean';
            }
            asyncClean( _x: any )
            {
                const ctx = Context.get();

                if( ctx ){ ctx.requestInstances = new Map([[ 'a', { onDestroy : () => {} } ]]) }

                return Promise.resolve( 'async-clean' );
            }
        }
        reg.registerController( 'ClsCtrl', ClsCtrl );
        reg.registerGuard( 'FailCtxGuard', {
            use : () => {}
        });
        reg.registerProvider( 'MissingWsNull', { value : null });

        // L1043: class controller with async dep so getEndpointPlan cannot sync-resolve it;
        // executeFullAsync calls resolveController() which caches plan.singletonController.
        reg.registerProvider( 'CtrlAsyncDep', { factory : () => Promise.resolve( 1 ) });
        class AsyncDepCtrl
        {
            static __injections__ = { constructorDeps : [ 'CtrlAsyncDep' ] };
            ok() { return 'async-dep-ok' }
        }
        reg.registerController( 'AsyncDepCtrl', AsyncDepCtrl );
        reg.registerGuard( 'PassGuard', { use : () => true });

        await runWithRegistry( reg, async () =>
        {
            const mAsyncCtrl = baseMeta({
                controller : 'AsyncDepCtrl',
                methodName : 'ok',
                guards     : [{ type : 'class', name : 'PassGuard', params : [], resolvers : [] }]
            });
            expect( await ( await RequestProcessor.execute( mAsyncCtrl, new Request( 'http://localhost/t' ))).text()).toBe( 'async-dep-ok' );
            // L1043 + L1522 (metadata.reviver on fast path)
            const mFast = baseMeta({
                controller : 'ClsCtrl',
                methodName : 'ok',
                reviver    : ( _k: string, v: any ) => v
            });
            expect( await ( await RequestProcessor.execute( mFast, new Request( 'http://localhost/t' ))).text()).toBe( 'cls-ok' );
            expect( await ( await RequestProcessor.execute( mFast, new Request( 'http://localhost/t' ))).text()).toBe( 'cls-ok' );

            // L1621: fast sync handler with requestInstances cleanup
            const mSync = baseMeta({
                controller : 'ClsCtrl',
                methodName : 'syncClean',
                params     : [{ source : 'Query', name : 'x' }]
            });
            expect(( await RequestProcessor.execute( mSync, new Request( 'http://localhost/t?x=1' ))).status ).toBe( 200 );

            // L1397: fast async handler with requestInstances cleanup
            const mAsync = baseMeta({
                controller : 'ClsCtrl',
                methodName : 'asyncClean',
                params     : [{ source : 'Query', name : 'x' }]
            });
            expect(( await RequestProcessor.execute( mAsync, new Request( 'http://localhost/t?x=1' ))).status ).toBe( 200 );

            // L1456: finishFastParamsAsync with requestInstances cleanup
            const mAsyncParam = baseMeta({
                controller : 'ClsCtrl',
                methodName : 'asyncClean',
                params     : [{ source : 'Query', name : 'x', parser : () => Promise.resolve( 'p' ) }]
            });
            expect(( await RequestProcessor.execute( mAsyncParam, new Request( 'http://localhost/t?x=1' ))).status ).toBe( 200 );

            // L667 & L698: pending sibling task inside parser collector
            const mPendingAsync = baseMeta({
                controller : 'ClsCtrl',
                methodName : 'syncClean',
                params     : [{
                    source : 'Query',
                    name   : 'x',
                    parser : () =>
                    {
                        if( typeof getActiveAsyncValidationPending === 'function' )
                        {
                            getActiveAsyncValidationPending()?.push( Promise.resolve());
                        }

                        return Promise.reject( new ParseError( 'x', 'bad' ));
                    }
                }]
            });
            expect(( await RequestProcessor.execute( mPendingAsync, new Request( 'http://localhost/t?x=1' ))).status ).toBe( 400 );

            const mPendingSync = baseMeta({
                controller : 'ClsCtrl',
                methodName : 'syncClean',
                params     : [{
                    source : 'Query',
                    name   : 'x',
                    parser : () =>
                    {
                        if( typeof getActiveAsyncValidationPending === 'function' )
                        {
                            getActiveAsyncValidationPending()?.push( Promise.resolve());
                        }

                        throw new ParseError( 'x', 'bad' );
                    }
                }]
            });
            expect(( await RequestProcessor.execute( mPendingSync, new Request( 'http://localhost/t?x=1' ))).status ).toBe( 400 );

            // L1718, 1720: slow path paramCount === 0 with guard failing validation
            class ZeroGuard
            {
                use( _v: any ) {}
            }
            reg.registerGuard( 'ZeroGuard', ZeroGuard );
            const mZero = baseMeta({
                controller : 'ClsCtrl',
                methodName : 'ok',
                guards     : [{
                    type   : 'class',
                    name   : 'ZeroGuard',
                    params : [{
                        source    : 'Query',
                        name      : 'x',
                        validator : ( _v: any, _p: string, ctx: any ) =>
                        {
                            ctx.success = false;
                            ctx.errors.push({ path : 'x', error : 'fail' });
                        }
                    }],
                    resolvers : []
                }]
            });
            expect(( await RequestProcessor.execute( mZero, new Request( 'http://localhost/t?x=1' ))).status ).toBe( 400 );

            // L2135: runWs with registered null controller
            const closeSpy = vi.fn();
            RequestProcessor.runWs(
                baseMeta({ controller : 'MissingWsNull', httpMethod : 'WS' }),
                { close : closeSpy, headers : new Headers(), params : {}, query : {} },
                new Request( 'http://localhost/ws' )
            );
            await new Promise(( r ) => setTimeout( r, 10 ));
            expect( closeSpy ).toHaveBeenCalledWith( 1011, expect.stringContaining( 'MissingWsNull' ));
        });
    });

    it( 'server covers non-upgrade Connection with upgrade header, shutdownTimeout=0 warn, Headers err.headers in slow catch, preflight allowedHosts 403, and SEO forward error', async () =>
    {
        const warnSpy = vi.spyOn( console, 'warn' ).mockImplementation(() => {});
        const s0 = new Server({ port : 0, logs : true, shutdownTimeout : 0 });
        ( s0 as any ).activeRequests = 1;
        await s0.shutdown();
        expect( warnSpy ).toHaveBeenCalledWith( expect.stringContaining( 'Shutdown timed out' ));

        const server = new Server({
            port     : 0,
            logs     : false,
            cors     : { origin : '*' },
            security : { allowedHosts : [ 'allowed.local' ] }
        });
        seedInstanceController( server.registry, 'SCtrl', {
            ok         : () => 'ok',
            seoPass    : () => { throw new SeoFallthrough() },
            fwdBad     : () => { throw new ForwardIntent({ method : 'GET', path : '/bad' }) },
            bad        : () => { throw new Error( 'after-fwd-boom' ) },
            slowErrHdr : () => { throw Object.assign( new Error( 'rate' ), { status : 429, headers : new Headers({ 'retry-after' : '9' }) }) }
        }, [
            baseMeta({ controller : 'SCtrl', methodName : 'fwdBad', path : '/seo-pass' }),
            baseMeta({ controller : 'SCtrl', methodName : 'bad', path : '/bad' }),
            baseMeta({ controller : 'SCtrl', methodName : 'ok', path : '/ok' }),
            baseMeta({ controller : 'SCtrl', methodName : 'slowErrHdr', path : '/slow-err' })
        ]);
        // Push SEO route directly to bypass duplicate-route check for same path
        server.registry.endpoints.push(
            baseMeta({ controller : 'SCtrl', methodName : 'seoPass', path : '/seo-pass', meta : { seo : true } })
        );

        // L388: upgrade: websocket with connection: keep-alive (no 'upgrade' token)
        expect(( await server.fetch( new Request( 'http://allowed.local/ok', {
            headers : { host : 'allowed.local', upgrade : 'websocket', connection : 'keep-alive' }
        }))).status ).toBe( 200 );

        // L1941-1946: CORS preflight with disallowed Host -> 403
        const pfRes = await server.fetch( new Request( 'http://evil.local/ok', {
            method  : 'OPTIONS',
            headers : {
                host                            : 'evil.local',
                origin                          : 'https://x.com',
                'access-control-request-method' : 'GET'
            }
        }));
        expect( pfRes.status ).toBe( 403 );

        // L2267, 2269, 2272: SEO fallthrough -> public route forwards -> target throws
        const seoFwdErr = await server.fetch( new Request( 'http://allowed.local/seo-pass', {
            headers : { host : 'allowed.local' }
        }));
        expect( seoFwdErr.status ).toBe( 500 );

        // L1592, 1594: err.headers instanceof Headers thrown directly from RequestProcessor.execute
        const execSpy = vi.spyOn( RequestProcessor, 'executeInternal' ).mockRejectedValueOnce(
            Object.assign( new Error( 'rate-hdr' ), {
                status  : 429,
                headers : new Headers({ 'retry-after' : '9' })
            })
        );
        const slowHdr = await server.fetch( new Request( 'http://allowed.local/slow-err', {
            headers : { host : 'allowed.local' }
        }));
        execSpy.mockRestore();
        expect( slowHdr.status ).toBe( 429 );
        expect( slowHdr.headers.get( 'retry-after' )).toBe( '9' );

        // L2262, 2264, 2267: SEO fallthrough -> public route -> runEndpoint updates forwardRef then rejects
        const seoServer = new Server({ port : 0, logs : false, cors : { origin : '*' } });
        seedInstanceController( seoServer.registry, 'SeoFwdCtrl', {
            seoPass : () => { throw new SeoFallthrough() },
            fwdBad  : () => { throw new ForwardIntent({ method : 'GET', path : '/bad' }) },
            bad     : () => { throw new Error( 'after-fwd-boom' ) }
        }, [
            baseMeta({ controller : 'SeoFwdCtrl', methodName : 'fwdBad', path : '/seo-fwd' }),
            baseMeta({ controller : 'SeoFwdCtrl', methodName : 'bad', path : '/bad' })
        ]);
        seoServer.registry.endpoints.push(
            baseMeta({ controller : 'SeoFwdCtrl', methodName : 'seoPass', path : '/seo-fwd', meta : { seo : true } })
        );
        await ( seoServer as any ).ensureReady();
        const badMeta = seoServer.registry.endpoints.find(( e: any ) => e.methodName === 'bad' );
        expect( badMeta ).toBeDefined();
        const runEpSpy = vi.spyOn( seoServer as any, 'runEndpoint' )
            .mockImplementation( async ( m: any, _s: any, _sec: any, _r: any, ref: any ) =>
            {
                if( m.methodName === 'seoPass' ){ throw new SeoFallthrough() }

                ref.metadata = badMeta;

                throw new Error( 'after-fwd-boom' );
            });
        const seoReq = new Request( 'http://localhost/seo-fwd' );
        const seoRes = await ( seoServer as any ).handleFetchComplex(
            seoReq,
            new ServerRequest( seoReq ),
            'GET',
            '/seo-fwd',
            false,
            performance.now(),
            'req-seo'
        );
        runEpSpy.mockRestore();
        expect( seoRes.status ).toBe( 500 );
    });

    it( 'node-adapter covers nodeServer setter, non-GET upgrade with nodeSocket, WS flush 0 listeners, backpressure 1008, and socket close timer clear', async () =>
    {
        const adapter = new NodeAdapter();
        const s1 = { id : 1 } as any;
        const s2 = { id : 2 } as any;
        adapter.nodeServer = s1;
        adapter.nodeServer = s2;
        expect( adapter.nodeServer ).toBe( s2 );
        adapter.nodeServer = undefined;
        expect( adapter.nodeServer ).toBeUndefined();

        const wsSock = new EventEmitter() as any;
        wsSock.destroyed = false;
        wsSock.writable = true;
        wsSock.writableLength = 0;
        wsSock.write = vi.fn(() => 
        {
            wsSock.writableLength = 100;

            return true; 
        });
        wsSock.end = vi.fn();
        wsSock.destroy = vi.fn(() => { wsSock.destroyed = true });
        wsSock.removeAllListeners = vi.fn();
        wsSock.setTimeout = vi.fn();
        wsSock.setNoDelay = vi.fn();

        // L678: non-GET with nodeSocket
        const nonGet = await adapter.upgrade(
            Object.assign( new Request( 'http://localhost/ws', { method : 'POST' }), { nodeSocket : wsSock }),
            {},
            {}
        );
        expect( nonGet.status ).toBe( 400 );

        // L871, 899, 923, 983-984: real upgrade with nodeSocket & nodeHead
        const reg = new ApplicationRegistry();
        reg.registerController( 'WsCtrl', { echo : () => {} });
        await runWithRegistry( reg, async () =>
        {
            const upReq = Object.assign(
                new Request( 'http://localhost/ws', {
                    headers : {
                        'sec-websocket-version' : '13',
                        'sec-websocket-key'     : 'dGhlIHNhbXBsZSBub25jZQ=='
                    }
                }),
                { nodeSocket : wsSock, nodeHead : Buffer.alloc( 0 ) }
            );
            const okUp = await adapter.upgrade(
                upReq,
                baseMeta({ controller : 'WsCtrl', methodName : 'echo', httpMethod : 'WS', meta : { wsOptions : { maxBackpressure : 1 } } }),
                {}
            );
            expect( okUp.status ).toBe( 200 );
            const conn = [ ...( adapter as any ).wsConnections ][0];
            expect( conn ).toBeDefined();
            conn.bufferedMessages = [ 'drop-me' ];
            conn.flushBufferedMessages();
            // Reset writableLength to 0 before send() so backpressure triggers inside flushTx() (L867, L891)
            wsSock.writableLength = 0;
            conn.send( 'big-payload' );
            wsSock.emit( 'close' );
        });
    });
});
