import { describe, it, expect, vi, afterEach } from 'vitest';
import { Server } from '../src/server.js';
import { RequestProcessor } from '../src/core/request-processor.js';
import { ForwardIntent, ServerResponse } from '../src/core/types.js';
import { seedInstanceController } from './helpers/testing.js';

afterEach(() =>
{
    vi.restoreAllMocks();
});

describe( 'Server 100% coverage', () =>
{
    it( 'covers router warnings, error emit with no listeners, duplicate shutdown, shutdown timeout warning, and start() catch cleanup', async () =>
    {
        const warnSpy = vi.spyOn( console, 'warn' ).mockImplementation(() => {});
        const server = new Server({ port : 0, logs : true, shutdownTimeout : 10 });

        // Overlapping dynamic routes trigger router warnings
        seedInstanceController( server.registry, 'WarnCtrl', {
            a : () => 'a',
            b : () => 'b'
        }, [
            { controller : 'WarnCtrl', methodName : 'a', httpMethod : 'GET', path : '/w/:id', params : [], guards : [], interceptors : [], middlewares : [], meta : {} },
            { controller : 'WarnCtrl', methodName : 'b', httpMethod : 'GET', path : '/w/:slug', params : [], guards : [], interceptors : [], middlewares : [], meta : {} }
        ]);

        // emit('error') with 0 listeners is swallowed
        expect(() => ( server as any ).internalEmit( 'error', new Error( 'ignored' ))).not.toThrow();

        // Force adapter.listen failure to test start() catch resetting serverAdapter
        const badAdapter = {
            listen              : async () => { throw new Error( 'bind-fail' ) },
            upgrade             : () => new Response( null, { status : 400 }),
            close               : async () => {},
            closeAllConnections : () => {}
        };
        vi.spyOn( server as any, 'selectAdapter' ).mockReturnValue( badAdapter );
        await expect( server.start()).rejects.toThrow( 'bind-fail' );
        expect(( server as any ).serverAdapter ).toBeUndefined();

        // Trigger router warning log during ensureReady
        await ( server as any ).ensureReady();
        expect( warnSpy ).toHaveBeenCalled();

        // Shutdown timeout warning with active request + duplicate shutdown()
        ( server as any ).activeRequests = 1;
        const p1 = server.shutdown();
        const p2 = server.shutdown();
        await Promise.all([ p1, p2 ]);
        expect( warnSpy ).toHaveBeenCalledWith( expect.stringContaining( 'Shutdown timed out' ));
    });

    it( 'covers non-upgrade Connection header, getFastExecOptions(undefined), resolveMaxRequestBodySize branches, immutable direct Response, Headers error headers, HEAD requests, allowedHosts 403, async ForwardIntent, and SEO forward error', async () =>
    {
        const server = new Server({
            port     : 0,
            logs     : false,
            security : { maxBodySize : '1kb', allowedHosts : [ 'allowed.local' ] },
            files    : { maxTotalSize : '5mb' }
        });

        seedInstanceController( server.registry, 'SrvEdgeCtrl', {
            ok       : () => 'hello',
            asyncFwd : async () =>
            {
                await Promise.resolve();
                throw new ForwardIntent({ method : 'GET', path : '/target' });
            },
            target     : () => 'forwarded-target',
            errHeaders : () =>
            {
                const err = Object.assign( new Error( 'too many' ), {
                    status  : 429,
                    headers : new Headers({ 'retry-after' : '30' })
                });
                throw err;
            },
            seoFail : () =>
            {
                throw new ForwardIntent({ method : 'GET', path : '/bad-target' });
            },
            badTarget : () =>
            {
                throw new Error( 'seo-target-boom' );
            }
        }, [
            {
                controller   : 'SrvEdgeCtrl',
                methodName   : 'ok',
                httpMethod   : 'GET',
                path         : '/ok',
                params       : [],
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : {}
            },
            {
                controller   : 'SrvEdgeCtrl',
                methodName   : 'asyncFwd',
                httpMethod   : 'GET',
                path         : '/afwd',
                params       : [],
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : {}
            },
            {
                controller   : 'SrvEdgeCtrl',
                methodName   : 'target',
                httpMethod   : 'GET',
                path         : '/target',
                params       : [],
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : {}
            },
            {
                controller   : 'SrvEdgeCtrl',
                methodName   : 'errHeaders',
                httpMethod   : 'GET',
                path         : '/err-headers',
                params       : [],
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : {}
            },
            {
                controller   : 'SrvEdgeCtrl',
                methodName   : 'seoFail',
                httpMethod   : 'GET',
                path         : '/seo-fail',
                params       : [],
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : { seo : true }
            },
            {
                controller   : 'SrvEdgeCtrl',
                methodName   : 'badTarget',
                httpMethod   : 'GET',
                path         : '/bad-target',
                params       : [],
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : {}
            }
        ]);

        // getFastExecOptions(undefined)
        expect(( server as any ).getFastExecOptions( undefined ).exposeErrors ).toBe( false );

        // resolveMaxRequestBodySize branches: files > base, endpoint body > max, unlimited body, unlimited file
        expect(( server as any ).resolveMaxRequestBodySize()).toBeGreaterThanOrEqual( 5 * 1024 * 1024 );

        const unlimBodySrv = new Server({ port : 0, logs : false, security : { maxBodySize : '1kb' } });
        seedInstanceController( unlimBodySrv.registry, 'UBCtrl', { h : () => 'x' }, [
            { controller : 'UBCtrl', methodName : 'h', httpMethod : 'GET', path : '/h', security : { maxBodySize : false }, params : [], guards : [], interceptors : [], middlewares : [], meta : {} }
        ]);
        expect(( unlimBodySrv as any ).resolveMaxRequestBodySize()).toBe( Number.MAX_SAFE_INTEGER );

        const bigBodySrv = new Server({ port : 0, logs : false, security : { maxBodySize : '1kb' } });
        seedInstanceController( bigBodySrv.registry, 'BBCtrl', { h : () => 'x' }, [
            { controller : 'BBCtrl', methodName : 'h', httpMethod : 'GET', path : '/h', security : { maxBodySize : '10mb' }, params : [], guards : [], interceptors : [], middlewares : [], meta : {} }
        ]);
        expect(( bigBodySrv as any ).resolveMaxRequestBodySize()).toBe( 10 * 1024 * 1024 );

        const unlimFileSrv = new Server({ port : 0, logs : false, security : { maxBodySize : '1kb' } });
        seedInstanceController( unlimFileSrv.registry, 'UFCtrl', { h : () => 'x' }, [
            { controller : 'UFCtrl', methodName : 'h', httpMethod : 'POST', path : '/h', files : { maxTotalSize : false }, params : [{ source : 'File' }], guards : [], interceptors : [], middlewares : [], meta : {} }
        ]);
        expect(( unlimFileSrv as any ).resolveMaxRequestBodySize()).toBe( Number.MAX_SAFE_INTEGER );

        const unlimGlobalFileSrv = new Server({ port : 0, logs : false, security : { maxBodySize : '1kb' }, files : { maxTotalSize : false } });
        expect(( unlimGlobalFileSrv as any ).resolveMaxRequestBodySize()).toBe( Number.MAX_SAFE_INTEGER );

        // finalizeResponse with immutable direct-body Response
        const directRes = new ServerResponse().status( 200 ).stream( 'immutable-body' ).toResponse();
        vi.spyOn( directRes.headers, 'set' ).mockImplementation(() => { throw new TypeError( 'immutable' ) });
        const cloned = ( server as any ).finalizeResponse( directRes, new Request( 'http://allowed.local/ok' ), 'req-1', undefined, undefined );
        expect( await cloned.text()).toBe( 'immutable-body' );

        await ( server as any ).ensureReady();

        // Connection header without 'upgrade' returns false
        const nonUpRes = await server.fetch( new Request( 'http://allowed.local/ok', {
            headers : { host : 'allowed.local', connection : 'keep-alive' }
        }));
        expect( nonUpRes.status ).toBe( 200 );

        // Disallowed Host returns 403
        const badHostRes = await server.fetch( new Request( 'http://evil.local/ok', {
            headers : { host : 'evil.local' }
        }));
        expect( badHostRes.status ).toBe( 403 );

        // HEAD on matched route strips body
        const headOk = await server.fetch( new Request( 'http://allowed.local/ok', {
            method  : 'HEAD',
            headers : { host : 'allowed.local' }
        }));
        expect( headOk.status ).toBe( 200 );
        expect( await headOk.text()).toBe( '' );

        // HEAD on 404 strips body
        const head404 = await server.fetch( new Request( 'http://allowed.local/nope', {
            method  : 'HEAD',
            headers : { host : 'allowed.local' }
        }));
        expect( head404.status ).toBe( 404 );
        expect( await head404.text()).toBe( '' );

        // err.headers instanceof Headers forwarded onto error response
        const errH = await server.fetch( new Request( 'http://allowed.local/err-headers', {
            headers : { host : 'allowed.local' }
        }));
        expect( errH.status ).toBe( 429 );
        expect( errH.headers.get( 'retry-after' )).toBe( '30' );

        // ForwardIntent in finishPublicAsync
        const afwd = await server.fetch( new Request( 'http://allowed.local/afwd', {
            headers : { host : 'allowed.local' }
        }));
        expect( afwd.status ).toBe( 200 );

        // SEO forward error updates finalMatch
        const seoErr = await server.fetch( new Request( 'http://allowed.local/seo-fail', {
            headers : { host : 'allowed.local' }
        }));
        expect( seoErr.status ).toBe( 500 );

        // HEAD async route strips body via finishPublicAsync
        const headAsync = await server.fetch( new Request( 'http://allowed.local/afwd', {
            method  : 'HEAD',
            headers : { host : 'allowed.local' }
        }));
        expect( headAsync.status ).toBe( 200 );
        expect( await headAsync.text()).toBe( '' );
        void RequestProcessor;
    });
});
