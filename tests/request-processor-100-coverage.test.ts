import { describe, it, expect, vi } from 'vitest';
import { ParseError, SerializationError } from '@webergency-utils/typechecker/runtime';
import { Context } from '../src/core/context.js';
import { ApplicationRegistry, runWithRegistry } from '../src/core/registry.js';
import { RequestProcessor, truncateWsReason } from '../src/core/request-processor.js';
import { ServerRequest } from '../src/core/server-request.js';
import { ForwardIntent, SeoFallthrough, ServerResponse } from '../src/core/types.js';
import { Scope } from '../src/decorators.js';

const baseMeta = ( overrides: Record<string, any> = {}): any => ({
    controller   : 'TestCtrl',
    methodName   : 'handle',
    httpMethod   : 'GET',
    path         : '/test',
    params       : [],
    guards       : [],
    interceptors : [],
    middlewares  : [],
    meta         : {},
    ...overrides
});

describe( 'RequestProcessor 100% coverage', () =>
{
    it( 'truncateWsReason truncates multi-byte UTF-8 without splitting code points', () =>
    {
        // Each emoji is 4 UTF-8 bytes; 3 emojis = 12 bytes, limit 10 -> 2 emojis (8 bytes)
        expect( truncateWsReason( '😀😀😀', 10 )).toBe( '😀😀' );
        expect( truncateWsReason( 'hello', 10 )).toBe( 'hello' );
    });

    it( 'covers SSE serializer, ServerResponse return, pending forward, and pre-aborted signal', async () =>
    {
        const reg = new ApplicationRegistry();
        const ctrl = {
            sseSerialized : async function* ()
            {
                yield 42;
            },
            sseServerRes : () =>
            {
                const sr = new ServerResponse();
                sr.status( 201 ).header( 'x-sse', '1' ).stream( 'ok' );

                return sr;
            },
            sseForward : () =>
            {
                const sr = new ServerResponse();
                sr.forward({ method : 'GET', path : '/other' });

                return sr;
            },
            sseAborted : async function* ()
            {
                yield { data : 'never' };
            }
        };
        reg.registerController( 'SseCtrl', ctrl );

        await runWithRegistry( reg, async () =>
        {
            // SSE with serializer on non-object chunk
            const serRes = await RequestProcessor.execute(
                baseMeta({
                    controller           : 'SseCtrl',
                    methodName           : 'sseSerialized',
                    meta                 : { sse : true },
                    returnTypeSerializer : ( v: number ) => JSON.stringify({ n : v })
                }),
                new Request( 'http://localhost/sse' )
            );
            expect( await serRes.text()).toContain( 'data: {"n":42}' );

            // SSE returning ServerResponse
            const srRes = await RequestProcessor.execute(
                baseMeta({ controller : 'SseCtrl', methodName : 'sseServerRes', meta : { sse : true } }),
                new Request( 'http://localhost/sse' )
            );
            expect( srRes.status ).toBe( 201 );
            expect( srRes.headers.get( 'x-sse' )).toBe( '1' );

            // SSE pending forward throws ForwardIntent
            await expect( RequestProcessor.execute(
                baseMeta({ controller : 'SseCtrl', methodName : 'sseForward', meta : { sse : true } }),
                new Request( 'http://localhost/sse' )
            )).rejects.toThrow( ForwardIntent );

            // SSE pre-aborted signal closes stream immediately
            const ac = new AbortController();
            const req = new ServerRequest( new Request( 'http://localhost/sse' ), { signal : ac.signal });
            let abortOnCheck = false;
            const origAborted = Object.getOwnPropertyDescriptor( AbortSignal.prototype, 'aborted' )!.get!;
            let checkCount = 0;
            Object.defineProperty( ac.signal, 'aborted', {
                get : () =>
                {
                    if( abortOnCheck )
                    {
                        checkCount += 1;

                        // First check is throwIfAborted inside if(plan.isSse), second check is inside signal.aborted for streamClosed
                        return checkCount >= 2;
                    }

                    return origAborted.call( ac.signal );
                }
            });
            ctrl.sseAborted = () =>
            {
                abortOnCheck = true;

                return ( async function* () { yield { data : 'never' } })();
            };
            const abortedRes = await RequestProcessor.execute(
                baseMeta({ controller : 'SseCtrl', methodName : 'sseAborted', meta : { sse : true } }),
                req
            );
            expect( await abortedRes.text()).toBe( '' );
        });
    });

    it( 'covers unknown param source, optional named @Body undefined, async param ParseError/rethrow with pending sibling, multipart named @Body, and forwardBody merges', async () =>
    {
        const reg = new ApplicationRegistry();
        const ctrl = {
            handle : ( ...args: any[]) => ({ args })
        };
        reg.registerController( 'ParamCtrl', ctrl );

        await runWithRegistry( reg, async () =>
        {
            // Unknown param source returns undefined
            const unkRes = await RequestProcessor.execute(
                baseMeta({
                    controller : 'ParamCtrl',
                    params     : [{ source : 'BogusSource' }]
                }),
                new Request( 'http://localhost/test' )
            );
            expect( await unkRes.json()).toEqual({ args : [ null ] });

            // Optional named @Body('x') when missing returns undefined
            const optBodyRes = await RequestProcessor.execute(
                baseMeta({
                    controller : 'ParamCtrl',
                    httpMethod : 'POST',
                    params     : [{ source : 'Body', name : 'missing', optional : true, validator : ( v: any ) => v }]
                }),
                new Request( 'http://localhost/test', {
                    method  : 'POST',
                    headers : { 'content-type' : 'application/json' },
                    body    : '{}'
                })
            );
            expect( await optBodyRes.json()).toEqual({ args : [ null ] });

            // Async parser rejecting with ParseError alongside a pending sibling promise
            const asyncParseErrRes = await RequestProcessor.execute(
                baseMeta({
                    controller : 'ParamCtrl',
                    httpMethod : 'POST',
                    params     : [
                        {
                            source : 'Query',
                            name   : 'a',
                            parser : () => Promise.reject( new ParseError( 'a', 'expected string' ))
                        },
                        {
                            source : 'Query',
                            name   : 'b',
                            parser : () => new Promise(( r ) => setTimeout(() => r( 'ok' ), 5 ))
                        }
                    ]
                }),
                new Request( 'http://localhost/test?a=1&b=2' )
            );
            expect( asyncParseErrRes.status ).toBe( 400 );

            // Async parser rejecting with non-ParseError alongside a pending sibling promise
            const asyncBoomRes = await RequestProcessor.execute(
                baseMeta({
                    controller : 'ParamCtrl',
                    params     : [
                        {
                            source : 'Query',
                            name   : 'a',
                            parser : () => Promise.reject( new Error( 'non-parse-boom' ))
                        },
                        {
                            source : 'Query',
                            name   : 'b',
                            parser : () => new Promise(( r ) => setTimeout(() => r( 'ok' ), 5 ))
                        }
                    ]
                }),
                new Request( 'http://localhost/test?a=1&b=2' )
            );
            expect( asyncBoomRes.status ).toBe( 500 );

            // Sync parser throwing ParseError with a sibling pending promise
            const syncBoomRes = await RequestProcessor.execute(
                baseMeta({
                    controller : 'ParamCtrl',
                    params     : [
                        {
                            source : 'Query',
                            name   : 'b',
                            parser : () => new Promise(( r ) => setTimeout(() => r( 'ok' ), 5 ))
                        },
                        {
                            source : 'Query',
                            name   : 'a',
                            parser : () => { throw new ParseError( 'a', 'bad' ) }
                        }
                    ]
                }),
                new Request( 'http://localhost/test?a=1&b=2' )
            );
            expect( syncBoomRes.status ).toBe( 400 );

            // Multipart named @Body('field')
            const boundary = 'wbbound';
            const mpBody = `--${boundary}\r\nContent-Disposition: form-data; name="field"\r\n\r\nhello-mp\r\n--${boundary}--\r\n`;
            const mpRes = await RequestProcessor.execute(
                baseMeta({
                    controller : 'ParamCtrl',
                    httpMethod : 'POST',
                    params     : [{ source : 'Body', name : 'field' }]
                }),
                new Request( 'http://localhost/test', {
                    method  : 'POST',
                    headers : { 'content-type' : `multipart/form-data; boundary=${boundary}` },
                    body    : mpBody
                })
            );
            expect( await mpRes.json()).toEqual({ args : [ 'hello-mp' ] });

            // forwardBody merge onto object body
            const fwdObjReq = new ServerRequest( new Request( 'http://localhost/test', {
                method  : 'POST',
                headers : { 'content-type' : 'application/json' },
                body    : '{"a":1}'
            }));
            fwdObjReq.forwardBody = { b : 2 };
            const fwdObjRes = await RequestProcessor.execute(
                baseMeta({ controller : 'ParamCtrl', httpMethod : 'POST', params : [{ source : 'Body', name : 'b' }] }),
                fwdObjReq
            );
            expect( await fwdObjRes.json()).toEqual({ args : [ 2 ] });

            // forwardBody object over empty/undefined body
            const fwdEmptyReq = new ServerRequest( new Request( 'http://localhost/test', { method : 'POST' }));
            fwdEmptyReq.forwardBody = { c : 3 };
            const fwdEmptyRes = await RequestProcessor.execute(
                baseMeta({ controller : 'ParamCtrl', httpMethod : 'POST', params : [{ source : 'Body', name : 'c' }] }),
                fwdEmptyReq
            );
            expect( await fwdEmptyRes.json()).toEqual({ args : [ 3 ] });

            // forwardBody primitive replaces bodyObj
            const fwdPrimReq = new ServerRequest( new Request( 'http://localhost/test', {
                method  : 'POST',
                headers : { 'content-type' : 'application/json' },
                body    : '{"a":1}'
            }));
            fwdPrimReq.forwardBody = 'raw-val';
            const fwdPrimRes = await RequestProcessor.execute(
                baseMeta({ controller : 'ParamCtrl', httpMethod : 'POST', params : [{ source : 'Body', name : 'a' }] }),
                fwdPrimReq
            );
            expect( await fwdPrimRes.json()).toEqual({ args : [ null ] });
        });
    });

    it( 'covers fast-path singletonController, reviver/files, requestInstances cleanup (sync/async/validation/error), async validator on non-async plan, and SeoFallthrough rethrow', async () =>
    {
        const reg = new ApplicationRegistry();
        const destroys: string[] = [];

        class ReqDep
        {
            static __injections__ = { scope : Scope.REQUEST };
            onDestroy() { destroys.push( 'gone' ) }
        }
        reg.registerProvider( 'ReqDep', ReqDep );

        const ctrl = {
            syncValFail : ( _x: any ) =>
            {
                return 'ok';
            },
            syncWithReqDep : ( _x: any ) =>
            {
                void reg.resolve( 'ReqDep' );

                return { ok : true };
            },
            asyncWithReqDep : async ( _x: any ) =>
            {
                await reg.resolve( 'ReqDep' );

                return { ok : true };
            },
            asyncThrowWithReqDep : async ( _x: any ) =>
            {
                await reg.resolve( 'ReqDep' );

                throw new Error( 'fast-async-err' );
            },
            syncThrowWithReqDep : ( _x: any ) =>
            {
                const ctx = Context.get();

                if( ctx )
                {
                    ctx.requestInstances = new Map([[ 'k', { onDestroy : () => { destroys.push( 'err-clean' ) } } ]]);
                }

                throw new Error( 'fast-sync-err' );
            },
            syncFallthrough : () =>
            {
                throw new SeoFallthrough();
            },
            guardedZero     : () => 'ok',
            guardedAsyncVal : ( v: any ) => ({ v })
        };
        reg.registerController( 'FastCtrl', ctrl );

        await runWithRegistry( reg, async () =>
        {
            // Fast path with reviver + routeFiles
            const reqRev = new ServerRequest( new Request( 'http://localhost/test?x=1' ), {
                reviver : ( _k, v ) => v
            });
            reqRev.routeFiles = { maxFiles : 2 };
            const r1 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'syncWithReqDep',
                    params     : [{ source : 'Query', name : 'x' }]
                }),
                reqRev
            );
            expect( r1.status ).toBe( 200 );

            // Fast path async result with requestInstances cleanup
            const r2 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'asyncWithReqDep',
                    params     : [{ source : 'Query', name : 'x' }]
                }),
                new Request( 'http://localhost/test?x=1' )
            );
            expect( r2.status ).toBe( 200 );

            // Fast path async error with requestInstances cleanup
            const r3 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'asyncThrowWithReqDep',
                    params     : [{ source : 'Query', name : 'x' }]
                }),
                new Request( 'http://localhost/test?x=1' )
            );
            expect( r3.status ).toBe( 500 );

            // Fast path sync error with requestInstances cleanup (hits finishFastError cleanup)
            const r4 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'syncThrowWithReqDep',
                    params     : [{ source : 'Query', name : 'x' }]
                }),
                new Request( 'http://localhost/test?x=1' )
            );
            expect( r4.status ).toBe( 500 );

            // Fast path validation failure with requestInstances set via validator
            const r5 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'syncValFail',
                    params     : [{
                        source    : 'Query',
                        name      : 'x',
                        validator : ( _v: any, _p: string, ctx: any ) =>
                        {
                            const reqCtx = Context.get();

                            if( reqCtx )
                            {
                                reqCtx.requestInstances = new Map([[ 'v', { onDestroy : () => { destroys.push( 'val-clean' ) } } ]]);
                            }
                            ctx.success = false;
                            ctx.errors.push({ path : 'x', error : 'bad' });

                            return undefined;
                        }
                    }]
                }),
                new Request( 'http://localhost/test?x=1' )
            );
            expect( r5.status ).toBe( 400 );

            // Fast path async param on fast plan (hits finishFastParamsAsync cleanup)
            const r6 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'asyncWithReqDep',
                    params     : [{
                        source : 'Query',
                        name   : 'x',
                        parser : () => Promise.resolve( 'hello' )
                    }]
                }),
                new Request( 'http://localhost/test?x=1' )
            );
            expect( r6.status ).toBe( 200 );

            // SeoFallthrough rethrown by handleExecuteError (via interceptor so slow path runs)
            reg.registerInterceptor( 'FallInt', { intercept : () => { throw new SeoFallthrough() } });
            await expect( RequestProcessor.execute(
                baseMeta({
                    controller   : 'FastCtrl',
                    methodName   : 'syncFallthrough',
                    interceptors : [ 'FallInt' ]
                }),
                new Request( 'http://localhost/test' )
            )).rejects.toThrow( SeoFallthrough );

            // Guard passes with paramCount === 0
            reg.registerGuard( 'OkGuard', { use : () => true });
            const r7 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'guardedZero',
                    guards     : [{ type : 'class', name : 'OkGuard', params : [], resolvers : [] }]
                }),
                new Request( 'http://localhost/test' )
            );
            expect( r7.status ).toBe( 200 );

            // Slow path (with guard) async parser when !plan.hasAsyncParams
            const r8 = await RequestProcessor.execute(
                baseMeta({
                    controller : 'FastCtrl',
                    methodName : 'guardedAsyncVal',
                    guards     : [{ type : 'class', name : 'OkGuard', params : [], resolvers : [] }],
                    params     : [{
                        source : 'Query',
                        name   : 'x',
                        parser : () => Promise.resolve( 'async-v' )
                    }]
                }),
                new Request( 'http://localhost/test?x=1' )
            );
            expect( r8.status ).toBe( 200 );

            expect( destroys.length ).toBeGreaterThanOrEqual( 2 );
        });
    });

    it( 'covers missing controller in runWs and executeRpc, plus RPC SerializationError and generic serializer error', async () =>
    {
        const reg = new ApplicationRegistry();

        const rpcCtrl = {
            serErr : () => ({ a : 1 }),
            genErr : () => ({ a : 1 })
        };
        reg.registerController( 'RpcErrCtrl', rpcCtrl );

        await runWithRegistry( reg, async () =>
        {
            // runWs missing controller closes with 4001 (runWs is synchronous void wrapping async)
            const closeSpy = vi.fn();
            RequestProcessor.runWs(
                baseMeta({ controller : 'MissingWsCtrl', httpMethod : 'WS' }),
                { close : closeSpy, headers : new Headers(), params : {}, query : {} },
                new Request( 'http://localhost/ws' )
            );
            await new Promise(( r ) => setTimeout( r, 10 ));

            // executeRpc missing controller throws (registerProvider { value: null } so resolve returns null)
            reg.registerProvider( 'MissingRpcCtrl', { value : null });
            await expect(
                RequestProcessor.executeRpc( baseMeta({ controller : 'MissingRpcCtrl', httpMethod : 'RPC' }), {})
            ).rejects.toThrow( 'Controller MissingRpcCtrl not registered' );

            // executeRpc SerializationError wrapped as Response validation failed
            await expect(
                RequestProcessor.executeRpc(
                    baseMeta({
                        controller           : 'RpcErrCtrl',
                        methodName           : 'serErr',
                        httpMethod           : 'RPC',
                        returnTypeSerializer : () => { throw new SerializationError( 'response.a', 'expected string' ) }
                    }),
                    {}
                )
            ).rejects.toThrow( 'Response validation failed:' );

            // executeRpc non-SerializationError rethrown directly
            await expect(
                RequestProcessor.executeRpc(
                    baseMeta({
                        controller           : 'RpcErrCtrl',
                        methodName           : 'genErr',
                        httpMethod           : 'RPC',
                        returnTypeSerializer : () => { throw new TypeError( 'raw-ser-err' ) }
                    }),
                    {}
                )
            ).rejects.toThrow( 'raw-ser-err' );
        });
    });
});
