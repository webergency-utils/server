import { Server } from '../src/server.js';
import { Scope } from '../src/decorators.js';
import
{
    WEBERGENCY_CONTROLLER,
    WEBERGENCY_GUARD,
    WEBERGENCY_INJECTABLE
}
    from '../src/core/symbols.js';
import { MultiBuffer } from '../src/helpers/multibuffer.js';
import { MultipartParser } from '../src/helpers/multipart.js';
import { WebsocketFrame } from '../src/helpers/ws-frame.js';
import { RateLimiter, type RateLimitConfig } from '../src/helpers/rate-limiter.js';
import { createBench, report } from './support.js';

class BenchMiddleware
{
    static __scope__ = Scope.SINGLETON;
    static __injections__ = { constructorDeps : [], propertyDeps : {} };

    use( _req: any, res: any ): void
    {
        res.header( 'x-bench-mw', '1' );
    }
}

( BenchMiddleware as any )[WEBERGENCY_INJECTABLE] = {
    kind  : 'provider',
    token : 'BenchMiddleware',
    scope : Scope.SINGLETON
};

class BenchGuard
{
    static __scope__ = Scope.SINGLETON;
    static __injections__ = { constructorDeps : [], propertyDeps : {} };

    use( auth?: string ): void
    {
        if( !auth ){ throw new Error( 'Unauthorized' ) }
    }
}

( BenchGuard as any )[WEBERGENCY_INJECTABLE] = {
    kind  : 'guard',
    token : 'BenchGuard',
    scope : Scope.SINGLETON
};

( BenchGuard as any )[WEBERGENCY_GUARD] = {
    params  : [{ source : 'Header', name : 'authorization', optional : true }],
    isAsync : false
};

class BenchInterceptorA
{
    static __scope__ = Scope.SINGLETON;
    static __injections__ = { constructorDeps : [], propertyDeps : {} };

    async intercept( _req: any, next: () => Promise<any> )
    {
        return await next();
    }
}

( BenchInterceptorA as any )[WEBERGENCY_INJECTABLE] = {
    kind  : 'interceptor',
    token : 'BenchInterceptorA',
    scope : Scope.SINGLETON
};

class BenchInterceptorB
{
    static __scope__ = Scope.SINGLETON;
    static __injections__ = { constructorDeps : [], propertyDeps : {} };

    async intercept( _req: any, next: () => Promise<any> )
    {
        return await next();
    }
}

( BenchInterceptorB as any )[WEBERGENCY_INJECTABLE] = {
    kind  : 'interceptor',
    token : 'BenchInterceptorB',
    scope : Scope.SINGLETON
};

class BenchHttpController
{
    ping()
    {
        return { ok : true };
    }

    getUser( id: string, tab?: string )
    {
        return { id, tab : tab ?? 'overview' };
    }

    createUser( body: { name : string, age : number })
    {
        return { created : true, name : body.name, age : body.age };
    }

    protectedPing()
    {
        return { ok : true };
    }
}

const idStr = ( raw: string ) => String( raw );
const bodyObj = ( raw: string ) => JSON.parse( raw );
const pingOut = ( val: { ok : boolean }) => `{"ok":${val.ok}}`;
const userOut = ( val: { id : string, tab : string }) => JSON.stringify( val );

( BenchHttpController as any )[WEBERGENCY_CONTROLLER] = {
    prefix    : '/api',
    endpoints : [
        {
            methodName           : 'ping',
            httpMethod           : 'GET',
            path                 : '/api/ping',
            params               : [],
            guards               : [],
            interceptors         : [],
            middlewares          : [],
            meta                 : {},
            returnTypeSerializer : pingOut
        },
        {
            methodName : 'getUser',
            httpMethod : 'GET',
            path       : '/api/users/:id',
            params     : [
                { source : 'Param', name : 'id', parser : idStr },
                { source : 'Query', name : 'tab', optional : true, parser : idStr }
            ],
            guards               : [],
            interceptors         : [],
            middlewares          : [],
            meta                 : {},
            returnTypeSerializer : userOut
        },
        {
            methodName : 'createUser',
            httpMethod : 'POST',
            path       : '/api/users',
            params     : [
                { source : 'Body', parser : bodyObj }
            ],
            guards       : [],
            interceptors : [],
            middlewares  : [],
            meta         : {}
        },
        {
            methodName : 'protectedPing',
            httpMethod : 'GET',
            path       : '/api/protected',
            params     : [],
            guards     : [
                { type : 'class', name : 'BenchGuard', resolvers : [], params : [], isAsync : false }
            ],
            interceptors         : [ 'BenchInterceptorA', 'BenchInterceptorB' ],
            middlewares          : [ 'BenchMiddleware' ],
            meta                 : {},
            returnTypeSerializer : pingOut
        }
    ]
};

function buildMultipartChunks( boundary: string, chunkSize: number ): Buffer[]
{
    const fileBytes = Buffer.alloc( 4096, 0x61 );
    const payload = Buffer.concat([
        Buffer.from(
            `--${boundary}\r\n`
            + 'Content-Disposition: form-data; name="title"\r\n\r\n'
            + 'Benchmark Upload\r\n'
            + `--${boundary}\r\n`
            + 'Content-Disposition: form-data; name="tags"\r\n\r\n'
            + 'perf,http,multipart\r\n'
            + `--${boundary}\r\n`
            + 'Content-Disposition: form-data; name="file"; filename="sample.bin"\r\n'
            + 'Content-Type: application/octet-stream\r\n\r\n',
            'utf8'
        ),
        fileBytes,
        Buffer.from( `\r\n--${boundary}--\r\n`, 'utf8' )
    ]);

    const chunks: Buffer[] = [];

    for( let offset = 0; offset < payload.length; offset += chunkSize )
    {
        chunks.push( payload.subarray( offset, Math.min( offset + chunkSize, payload.length )));
    }

    return chunks;
}

function buildMaskedFrame( payload: string | Buffer, opcode?: number ): Buffer
{
    const tx = new MultiBuffer();
    WebsocketFrame.write( tx, payload, { mask : true, opcode });

    return tx.spliceConcat( 0, tx.length );
}

export async function httpSuite(): Promise<void>
{
    const server = new Server({
        port         : 0,
        signals      : false,
        controllers  : [BenchHttpController],
        providers    : [BenchMiddleware],
        guards       : [BenchGuard],
        interceptors : [ BenchInterceptorA, BenchInterceptorB ]
    });
    await server.ensureReady();

    const postPayload = '{"name":"Ada","age":36}';

    // Sanity-check all HTTP pipeline fixtures once before benchmarking.
    const checkPing = await server.fetch( new Request( 'http://localhost/api/ping' ));
    const checkUser = await server.fetch( new Request( 'http://localhost/api/users/42?tab=activity' ));
    const checkCreate = await server.fetch( new Request( 'http://localhost/api/users', {
        method  : 'POST',
        headers : { 'content-type' : 'application/json' },
        body    : postPayload
    }));
    const checkProtected = await server.fetch( new Request( 'http://localhost/api/protected', {
        headers : {
            'authorization' : 'Bearer bench-token',
            'x-request-id'  : 'bench-req-check'
        }
    }));

    if( checkPing.status !== 200 || checkUser.status !== 200 || checkCreate.status !== 200 )
    {
        throw new Error(
            `HTTP pipeline fixture failed: ping=${checkPing.status}, user=${checkUser.status}, create=${checkCreate.status}`
        );
    }

    if( checkProtected.status !== 200 || checkProtected.headers.get( 'x-bench-mw' ) !== '1' )
    {
        throw new Error( `Protected pipeline fixture failed: status=${checkProtected.status}` );
    }

    const bench = createBench();

    bench
        .add( 'GET static JSON (AOT serializer)', async () =>
        {
            await server.fetch( new Request( 'http://localhost/api/ping', {
                headers : { 'x-request-id' : 'bench-req-1' }
            }));
        })
        .add( 'GET :id + ?query (AOT parser + serializer)', async () =>
        {
            await server.fetch( new Request( 'http://localhost/api/users/42?tab=activity', {
                headers : { 'x-request-id' : 'bench-req-2' }
            }));
        })
        .add( 'POST JSON body', async () =>
        {
            await server.fetch( new Request( 'http://localhost/api/users', {
                method  : 'POST',
                headers : {
                    'content-type' : 'application/json',
                    'x-request-id' : 'bench-req-3'
                },
                body : postPayload
            }));
        })
        .add( 'GET middleware + guard + 2x interceptor', async () =>
        {
            await server.fetch( new Request( 'http://localhost/api/protected', {
                headers : {
                    'authorization' : 'Bearer bench-token',
                    'x-request-id'  : 'bench-req-4'
                }
            }));
        });

    await report( 'HTTP pipeline (server.fetch)', bench );

    // MultiBuffer fixture: 16 chunks with a boundary-spanning needle near the middle.
    const mbChunks: Buffer[] = [];

    for( let i = 0; i < 16; i++ )
    {
        mbChunks.push( Buffer.alloc( 256, 0x41 + i ));
    }

    const needle = Buffer.from( '--bench-boundary--\r\n', 'utf8' );
    needle.subarray( 0, 10 ).copy( mbChunks[7], 246 );
    needle.subarray( 10 ).copy( mbChunks[8], 0 );

    // Multipart fixture: 2 text fields + 4KB file split into 512B chunks.
    const multipartBoundary = '----WebergencyBenchBoundary7MA4YWxkTrZu0gW';
    const multipartChunks = buildMultipartChunks( multipartBoundary, 512 );

    // WS frame decoding fixtures: pre-encoded masked client frames + reusable scratch copies
    // (WebsocketFrame.read unmasks payloads in place, so each iteration copies from the immutable template).
    const wsTextFrame = buildMaskedFrame( JSON.stringify({ type : 'ping', seq : 42, payload : 'hello-webergency' }), 0x1 );
    const wsTextScratch = Buffer.allocUnsafe( wsTextFrame.length );
    const wsBinaryFrame = buildMaskedFrame( Buffer.alloc( 4096, 0x5a ), 0x2 );
    const wsBinaryScratch = Buffer.allocUnsafe( wsBinaryFrame.length );
    const wsRx = new MultiBuffer();
    const wsState = {};
    let wsDecoded = 0;
    const wsEmit = ( event: string ) =>
    {
        if( event === 'message' ){ wsDecoded++ }
    };

    // Sanity-check WS frame decoding once before benchmarking.
    wsTextFrame.copy( wsTextScratch );
    wsRx.append( wsTextScratch );
    WebsocketFrame.read( wsRx, wsEmit, undefined, wsState );

    if( wsDecoded !== 1 ){ throw new Error( 'WS frame fixture did not decode a message' ) }

    // Rate limiter fixtures: 64 rotating IPs, high cap to measure steady-state accounting.
    const rateIps = Array.from({ length : 64 }, ( _, idx ) => `10.0.0.${idx + 1}` );
    const fixedLimiter = new RateLimiter();
    const slidingLimiter = new RateLimiter();
    const fixedConfig: RateLimitConfig = { max : 1_000_000_000, window : '1m', strategy : 'fixed' };
    const slidingConfig: RateLimitConfig = { max : 1_000_000_000, window : '1m', strategy : 'sliding' };
    let fixedCursor = 0;
    let slidingCursor = 0;

    const helpersBench = createBench();

    helpersBench
        .add( 'MultiBuffer append + indexOf + splice', () =>
        {
            const mb = new MultiBuffer();

            for( let i = 0; i < mbChunks.length; i++ ){ mb.append( mbChunks[i]) }

            const pos = mb.indexOf( needle );
            mb.splice( 0, pos + needle.length );
        })
        .add( 'MultipartParser (fields + 4KB file)', async () =>
        {
            const parser = new MultipartParser( multipartBoundary );

            for( let i = 0; i < multipartChunks.length; i++ )
            {
                parser.append( multipartChunks[i]);
                await parser.parse();
            }

            await parser.finish();
        })
        .add( 'WebsocketFrame.read (masked 64B text)', () =>
        {
            wsTextFrame.copy( wsTextScratch );
            wsRx.append( wsTextScratch );
            WebsocketFrame.read( wsRx, wsEmit, undefined, wsState );
        })
        .add( 'WebsocketFrame.read (masked 4KB bin)', () =>
        {
            wsBinaryFrame.copy( wsBinaryScratch );
            wsRx.append( wsBinaryScratch );
            WebsocketFrame.read( wsRx, wsEmit, undefined, wsState );
        })
        .add( 'RateLimiter.consume (fixed window)', () =>
        {
            fixedLimiter.consume( rateIps[fixedCursor++ & 63], '/api/users', fixedConfig, 'GET' );
        })
        .add( 'RateLimiter.consume (sliding window)', () =>
        {
            slidingLimiter.consume( rateIps[slidingCursor++ & 63], '/api/users', slidingConfig, 'GET' );
        });

    await report( 'HTTP helpers (multipart, MultiBuffer, WS, rate limit)', helpersBench );
}
