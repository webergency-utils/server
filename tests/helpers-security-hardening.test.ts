import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFormBag } from '../src/helpers/parsers.js';
import { MultiBuffer } from '../src/helpers/multibuffer.js';
import
{
    MultipartParser,
    MultipartPayload,
    UploadedFile,
    parseMultipartStream
}
    from '../src/helpers/multipart.js';
import { openFileStorage, processMultipartUpload } from '../src/helpers/file-upload.js';
import { MAX_WS_FRAGMENTS, WebsocketFrame, maskPayload } from '../src/helpers/ws-frame.js';
import { handleCors, matchWildcard } from '../src/helpers/cors.js';
import { generateSecurityHeaders, isHostAllowed, parseSize } from '../src/helpers/security.js';
import { RateLimiter, parseWindow } from '../src/helpers/rate-limiter.js';
import { readRawBody, requestLikelyHasBody } from '../src/helpers/request-reader.js';
import { REDACTED, clientErrorBody, errorLogFields } from '../src/helpers/error-response.js';
import { parseHeaders } from '../src/helpers/http-header-parse.js';
import { pathMatcher } from '../src/helpers/match.js';
import { parseAnyJson, parseAnyQuery, reviveAny } from '../src/helpers/reviver.js';

function streamFrom( buffer: Buffer, chunkSize = 64 ): ReadableStream<Uint8Array>
{
    return new ReadableStream({
        start( controller )
        {
            for( let i = 0; i < buffer.length; i += chunkSize )
            {
                controller.enqueue( buffer.subarray( i, Math.min( i + chunkSize, buffer.length )));
            }

            controller.close();
        }
    });
}

function makeWsFrame( b0: number, payload: Buffer | string = Buffer.alloc( 0 )): Buffer
{
    const body = typeof payload === 'string' ? Buffer.from( payload, 'utf8' ) : payload;
    const mask = Buffer.from([ 0x11, 0x22, 0x33, 0x44 ]);
    const masked = Buffer.from( body );
    maskPayload( mask, masked );

    if( body.length < 126 )
    {
        return Buffer.concat([
            Buffer.from([ b0, 0x80 | body.length ]),
            mask,
            masked
        ]);
    }

    const header = Buffer.alloc( 4 );
    header[0] = b0;
    header[1] = 0x80 | 126;
    header.writeUInt16BE( body.length, 2 );

    return Buffer.concat([ header, mask, masked ]);
}

describe( 'Helpers Security, DoS & Reliability Hardening', () =>
{
    describe( '1. Multipart & MultiBuffer hardening', () =>
    {
        it( 'should never mutate UploadedFile instances or crash on scalar/bracket collisions in assignFormValue', () =>
        {
            // Arrange
            const file = new UploadedFile( 'avatar', 'pic.png', 'image/png', {});
            file.path = '/safe/uploads/abc.png';

            const bag = createFormBag();

            // Act — attempt property spoofing against UploadedFile and scalar/bracket collisions
            bag.assign( 'avatar', file );
            bag.assign( 'avatar[path]', '/etc/passwd' );
            bag.assign( 'avatar[mime]', 'text/html' );

            bag.assign( 'a', 'x' );
            bag.assign( 'a[b]', 'y' );

            bag.assign( 'deep', 'scalar' );
            bag.assign( 'deep[x][y]', 'z' );

            bag.assign( 'arr', 'first' );
            bag.assign( 'arr[]', 'second' );

            bag.assign( 'arrObj', 'first' );
            bag.assign( 'arrObj[][name]', 'Ada' );

            // Assert — UploadedFile instance was never mutated
            expect( file.path ).toBe( '/safe/uploads/abc.png' );
            expect( file.mime ).toBe( 'image/png' );
            expect( bag.avatar ).not.toBe( file );
            expect( bag.avatar[0]).toBe( file );
            expect( bag.avatar.path ).toBe( '/etc/passwd' );

            // Scalar/bracket collisions preserve values without TypeError
            expect( bag.a ).toEqual({ 0 : 'x', b : 'y' });
            expect( bag.deep ).toEqual({ 0 : 'scalar', x : { y : 'z' } });
            expect( bag.arr ).toEqual([ 'first', 'second' ]);
            expect( bag.arrObj ).toEqual([ 'first', { name : 'Ada' } ]);
        });

        it( 'should prevent UploadedFile mutation via MultipartPayload.toObject()', async () =>
        {
            // Arrange
            const boundary = 'spoofb';
            const raw = Buffer.from([
                `--${boundary}`,
                'Content-Disposition: form-data; name="avatar"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNG',
                `--${boundary}`,
                'Content-Disposition: form-data; name="avatar[path]"\r\n\r\n/etc/shadow',
                `--${boundary}--\r\n`
            ].join( '\r\n' ));

            // Act
            const parsed = await parseMultipartStream( streamFrom( raw ), `multipart/form-data; boundary=${boundary}` );
            const payload = MultipartPayload.from( parsed );
            const file = payload.file( 'avatar' )!;
            file.path = '/var/uploads/real.png';

            const obj = payload.toObject();

            // Assert
            expect( file.path ).toBe( '/var/uploads/real.png' );
            expect( obj.avatar ).not.toBeInstanceOf( UploadedFile );
            expect( obj.avatar[0]).toBe( file );
        });

        it( 'should enforce maxFieldSize incrementally for unclosed text fields, preambles, and nested multipart parts', async () =>
        {
            // 1. Unclosed text field exceeding maxFieldSize mid-stream (maxTotalSize is much larger)
            const boundary = 'incb';
            const parser = new MultipartParser( boundary, { maxFieldSize : 32, maxTotalSize : 1024 * 1024 });
            parser.append( Buffer.from( `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n` ));
            await parser.parse();

            parser.append( Buffer.from( 'a'.repeat( 64 )));
            await expect( parser.parse()).rejects.toMatchObject({ status : 413 });

            // 2. Oversized preamble before first boundary
            const preambleParser = new MultipartParser( boundary, { maxFieldSize : 16, maxTotalSize : 1024 * 1024 });
            preambleParser.append( Buffer.from( 'p'.repeat( 64 )));
            await expect( preambleParser.parse()).rejects.toMatchObject({ status : 413 });

            // 3. Unclosed nested multipart/* part exceeding maxFieldSize
            const nestedParser = new MultipartParser( boundary, { maxFieldSize : 32, maxTotalSize : 1024 * 1024 });
            nestedParser.append( Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="bundle"\r\nContent-Type: multipart/mixed; boundary=inner\r\n\r\n`
            ));
            await nestedParser.parse();

            nestedParser.append( Buffer.from( 'n'.repeat( 64 )));
            await expect( nestedParser.parse()).rejects.toMatchObject({ status : 413 });

            // 4. Exact maxFieldSize value still succeeds without false positives
            const exactBody = Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="ok"\r\n\r\n${'x'.repeat( 32 )}\r\n--${boundary}--\r\n`
            );
            const okResult = await parseMultipartStream(
                streamFrom( exactBody, 5 ),
                `multipart/form-data; boundary=${boundary}`,
                { maxFieldSize : 32 }
            );
            expect( okResult.fields.ok ).toBe( 'x'.repeat( 32 ));
        });

        it( 'should scan large small-chunk text fields in linear time via scanOffset cursor', async () =>
        {
            // Arrange — 128 KiB text field fed in 64-byte chunks (2048 chunks)
            const boundary = 'linbound';
            const value = 'z'.repeat( 128 * 1024 );
            const wire = Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="big"\r\n\r\n${value}\r\n--${boundary}--\r\n`
            );

            // Act
            const started = Date.now();
            const result = await parseMultipartStream(
                streamFrom( wire, 64 ),
                `multipart/form-data; boundary=${boundary}`,
                { maxFieldSize : 256 * 1024, maxTotalSize : 512 * 1024 }
            );

            // Assert
            expect( Date.now() - started ).toBeLessThan( 1000 );
            expect( result.fields.big ).toBe( value );
        });

        it( 'should reject immediately in UploadedFile.end() when stream errored earlier and never hang on close during backpressure', async () =>
        {
            // 1. UploadedFile.end() checks this.error before waiting
            const erroredFile = new UploadedFile( 'f', 'a.bin', 'application/octet-stream', {});
            const fakeErrStream = new EventEmitter() as any;
            fakeErrStream.write = () => true;
            fakeErrStream.end = () => { /* intentionally never calls callback */ };
            fakeErrStream.destroyed = false;
            ( erroredFile as any ).writeStream = fakeErrStream;
            ( erroredFile as any ).error = new Error( 'disk full' );

            await expect( erroredFile.end()).rejects.toThrow( 'disk full' );

            // 2. UploadedFile.write() backpressure resolves/rejects when stream closes before drain
            const bpFile = new UploadedFile( 'f', 'b.bin', 'application/octet-stream', {});
            const fakeBpStream = new EventEmitter() as any;
            fakeBpStream.write = () => false;
            fakeBpStream.destroyed = false;
            fakeBpStream.writableEnded = false;
            ( bpFile as any ).fileMode = 'disk';
            ( bpFile as any ).writeStream = fakeBpStream;

            const writePromise = bpFile.write( Buffer.from( 'chunk' ));
            expect( writePromise ).toBeInstanceOf( Promise );
            fakeBpStream.emit( 'close' );
            await expect( writePromise ).resolves.toBeUndefined();

            // 3. UploadedFile.write() backpressure rejects when stream errors before drain
            const bpErrFile = new UploadedFile( 'f', 'c.bin', 'application/octet-stream', {});
            const fakeBpErrStream = new EventEmitter() as any;
            fakeBpErrStream.write = () => false;
            fakeBpErrStream.destroyed = false;
            fakeBpErrStream.writableEnded = false;
            ( bpErrFile as any ).fileMode = 'disk';
            ( bpErrFile as any ).writeStream = fakeBpErrStream;

            const errWritePromise = bpErrFile.write( Buffer.from( 'chunk' ));
            fakeBpErrStream.emit( 'error', new Error( 'EIO' ));
            await expect( errWritePromise ).rejects.toThrow( 'EIO' );
        });

        it( 'should clean up nested MultipartParser disk temp files if ingestNestedMultipart fails', async () =>
        {
            // Arrange — nested multipart writes one disk file then fails on incomplete closing boundary
            const dir = await mkdtemp( join( tmpdir(), 'wu-nested-clean-' ));
            const outer = 'outerb';
            const inner = 'innerb';
            const brokenNested = [
                `--${inner}`,
                'Content-Disposition: form-data; name="doc"; filename="nested.txt"\r\nContent-Type: text/plain\r\n\r\nhello-nested',
                `--${inner}`,
                'Content-Disposition: form-data; name="truncated"\r\n\r\nno-closing-boundary'
            ].join( '\r\n' );

            const wire = Buffer.from(
                `--${outer}\r\nContent-Disposition: form-data; name="wrap"\r\nContent-Type: multipart/mixed; boundary=${inner}\r\n\r\n${brokenNested}\r\n--${outer}--\r\n`
            );

            try
            {
                // Act / Assert
                await expect( processMultipartUpload(
                    streamFrom( wire, 32 ),
                    `multipart/form-data; boundary=${outer}`,
                    { dest : dir, filename : 'nested-temp.txt' }
                )).rejects.toMatchObject({ status : 400 });

                expect( await readdir( dir )).toEqual([]);
            }
            finally
            {
                await rm( dir, { recursive : true, force : true });
            }
        });

        it( 'should honor offset in MultiBuffer.partialIndexOf and handle empty/edge equals calls safely', () =>
        {
            // partialIndexOf offset handling
            const mb = new MultiBuffer( Buffer.from( 'xxab' ));
            expect( mb.partialIndexOf( Buffer.from( 'abcd' ), 0 )).toBe( 2 );
            expect( mb.partialIndexOf( Buffer.from( 'abcd' ), 2 )).toBe( 2 );
            expect( mb.partialIndexOf( Buffer.from( 'abcd' ), 3 )).toBe( -1 );
            expect( mb.partialIndexOf( Buffer.from( 'abcd' ), 4 )).toBe( -1 );
            expect( mb.partialIndexOf( Buffer.from( 'abcd' ), -1 )).toBe( -1 );
            expect( mb.partialIndexOf( Buffer.from( 'abcd' ), -2 )).toBe( 2 );

            // MultiBuffer.equals zero-length & boundary regression (fuzzer #88)
            const empty = new MultiBuffer();
            expect( empty.equals( Buffer.alloc( 0 ), 0 )).toBe( true );
            expect( empty.equals( Buffer.from( 'a' ), 0 )).toBe( false );
            expect( empty.equals( Buffer.alloc( 0 ), -1 )).toBe( false );
            expect( empty.equals( Buffer.alloc( 0 ), 1 )).toBe( false );

            expect( mb.equals( Buffer.alloc( 0 ), 0 )).toBe( true );
            expect( mb.equals( Buffer.alloc( 0 ), 4 )).toBe( true );
            expect( mb.equals( Buffer.from( 'x' ), 4, 0 )).toBe( true );
            expect( mb.equals( Buffer.from( 'x' ), -1 )).toBe( false );
        });

        it( 'should reject pre-existing symlinks on disk uploads without modifying or unlinking the target', async () =>
        {
            // Arrange
            const dir = await mkdtemp( join( tmpdir(), 'wu-symlink-' ));
            const outsideDir = await mkdtemp( join( tmpdir(), 'wu-outside-' ));
            const targetFile = join( outsideDir, 'secret.txt' );
            const symlinkFile = join( dir, 'avatar.png' );

            try
            {
                await writeFile( targetFile, 'original-secret', 'utf8' );
                await symlink( targetFile, symlinkFile );

                // 1. Direct UploadedFile.save(symlink)
                const directFile = new UploadedFile( 'avatar', 'avatar.png', 'image/png', {});
                expect(() => directFile.save( symlinkFile )).toThrow( /symbolic link/i );
                expect( directFile.path ).toBeUndefined();

                // 2. openFileStorage / processMultipartUpload with colliding fixed filename
                const storageFile = new UploadedFile( 'avatar', 'avatar.png', 'image/png', {});
                await expect( openFileStorage( storageFile, {
                    dest     : dir,
                    filename : 'avatar.png'
                })).rejects.toMatchObject({ status : 400 });

                // Assert — target file is completely untouched
                expect( await readFile( targetFile, 'utf8' )).toBe( 'original-secret' );
            }
            finally
            {
                await rm( dir, { recursive : true, force : true });
                await rm( outsideDir, { recursive : true, force : true });
            }
        });
    });

    describe( '2. WebSocket frame hardening', () =>
    {
        it( 'should cap empty continuation fragments at MAX_WS_FRAGMENTS to prevent OOM DoS', () =>
        {
            // Arrange — 1 opening empty fragment + MAX_WS_FRAGMENTS empty continuations
            const frames: Buffer[] = [ makeWsFrame( 0x01, '' ) ];

            for( let i = 0; i < MAX_WS_FRAGMENTS; i++ )
            {
                frames.push( makeWsFrame( 0x00, '' ));
            }

            const rx = new MultiBuffer( Buffer.concat( frames ));
            const events: string[] = [];

            // Act
            WebsocketFrame.read( rx, ( event ) => { events.push( event ) }, undefined, {});

            // Assert
            expect( events ).toEqual([ 'limit_exceeded' ]);
        });

        it( 'should stop parsing remaining buffered frames after a Close control frame', () =>
        {
            // Arrange — Close frame followed by a text frame in the same buffer
            const closePayload = Buffer.alloc( 2 );
            closePayload.writeUInt16BE( 1000, 0 );
            const rx = new MultiBuffer( Buffer.concat([
                makeWsFrame( 0x88, closePayload ),
                makeWsFrame( 0x81, 'after-close' )
            ]));
            const events: Array<{ event : string, args : any[] }> = [];

            // Act
            WebsocketFrame.read( rx, ( event, ...args ) => { events.push({ event, args }) }, undefined, {});

            // Assert
            expect( events ).toHaveLength( 1 );
            expect( events[0].event ).toBe( 'closing' );
            expect( events[0].args[0]).toBe( 1000 );
        });

        it( 'should not count interleaved control frame length against maxPayload or state.fragmentSize', () =>
        {
            // Arrange — maxPayload is 4 bytes; fragment is 4 bytes + interleaved 10-byte ping + empty final continuation
            const rx = new MultiBuffer( Buffer.concat([
                makeWsFrame( 0x01, 'abcd' ),
                makeWsFrame( 0x89, '0123456789' ),
                makeWsFrame( 0x80, '' )
            ]));
            const events: Array<{ event : string, args : any[] }> = [];
            const state = {};

            // Act
            WebsocketFrame.read( rx, ( event, ...args ) => { events.push({ event, args }) }, { maxPayload : 4 }, state );

            // Assert
            expect( events.map( e => e.event )).toEqual([ 'ping', 'message' ]);
            expect( events[1].args[0]).toBe( 'abcd' );
        });

        it( 'should mask and unmask payloads >= 32 bytes across all byte alignments', () =>
        {
            // Arrange
            const mask = Buffer.from([ 0xde, 0xad, 0xbe, 0xef ]);

            for( let offset = 0; offset < 4; offset++ )
            {
                const backing = Buffer.alloc( 128 );
                const original = Buffer.alloc( 73 );

                for( let i = 0; i < original.length; i++ )
                {
                    original[i] = ( i * 37 ) & 0xff;
                }

                original.copy( backing, offset );
                const slice = backing.subarray( offset, offset + original.length );

                // Act — double-XOR must round-trip identically
                maskPayload( mask, slice );
                expect( slice.equals( original )).toBe( false );
                maskPayload( mask, slice );

                // Assert
                expect( slice.equals( original )).toBe( true );
            }
        });
    });

    describe( '3. CORS, Security, Rate Limiter, Reader, Error, Headers, Match & Reviver', () =>
    {
        it( 'should support allowedHeaders boolean and function rules in cors.ts', () =>
        {
            const makePreflight = ( reqHeaders: string ) => new Request( 'http://localhost/x', {
                method  : 'OPTIONS',
                headers : {
                    Origin                           : 'https://app.example',
                    'Access-Control-Request-Method'  : 'POST',
                    'Access-Control-Request-Headers' : reqHeaders
                }
            });

            // allowedHeaders: false rejects all requested headers (does not fall back to default)
            const resFalse = handleCors( makePreflight( 'content-type, authorization' ), {
                origin         : '*',
                allowedHeaders : false
            }) as Response;
            expect( resFalse.status ).toBe( 204 );
            expect( resFalse.headers.get( 'Access-Control-Allow-Headers' )).toBeNull();

            // allowedHeaders: true permits any requested header
            const resTrue = handleCors( makePreflight( 'x-any-1, x-any-2' ), {
                origin         : '*',
                allowedHeaders : true
            }) as Response;
            expect( resTrue.headers.get( 'Access-Control-Allow-Headers' )).toBe( 'x-any-1, x-any-2' );

            // allowedHeaders: predicate function filters requested headers
            const resFn = handleCors( makePreflight( 'x-app-id, x-blocked, x-app-ver' ), {
                origin         : '*',
                allowedHeaders : ( h: string ) => h.toLowerCase().startsWith( 'x-app-' )
            }) as Response;
            expect( resFn.headers.get( 'Access-Control-Allow-Headers' )).toBe( 'x-app-id, x-app-ver' );
        });

        it( 'should not reflect literal wildcard origin when Origin header is absent and should emit Vary on preflights', () =>
        {
            // Missing Origin header with wildcard originRule must not emit literal 'https://*.example.com'
            const noOrigin = new Request( 'http://localhost/x' );
            const headers = handleCors( noOrigin, { origin : 'https://*.example.com' }) as Record<string, string>;
            expect( headers['Access-Control-Allow-Origin']).toBeUndefined();
            expect( headers['Vary']).toBe( 'Origin' );

            // Preflight Vary includes Access-Control-Request-Method & Access-Control-Request-Headers
            const pf = new Request( 'http://localhost/x', {
                method  : 'OPTIONS',
                headers : {
                    Origin                          : 'https://sub.example.com',
                    'Access-Control-Request-Method' : 'POST'
                }
            });
            const pfWildcard = handleCors( pf, { origin : '*' }) as Response;
            expect( pfWildcard.headers.get( 'Vary' )).toBe( 'Access-Control-Request-Method, Access-Control-Request-Headers' );

            const pfScoped = handleCors( pf, { origin : 'https://*.example.com' }) as Response;
            expect( pfScoped.headers.get( 'Access-Control-Allow-Origin' )).toBe( 'https://sub.example.com' );
            expect( pfScoped.headers.get( 'Vary' )).toBe( 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers' );
        });

        it( 'should match wildcards in linear time without ReDoS and treat ? literally', () =>
        {
            // Literal `?` is not a regex optional quantifier
            expect( matchWildcard( 'https://sub.example.com?x=1', 'https://*.example.com?x=1' )).toBe( true );
            expect( matchWildcard( 'https://sub.example.cox=1', 'https://*.example.com?x=1' )).toBe( false );

            // Multi-`*` ReDoS pattern finishes instantaneously
            const evilInput = 'a'.repeat( 30_000 ) + 'b';
            const evilPattern = '*a'.repeat( 20 ) + '*c';
            const started = Date.now();
            const matched = matchWildcard( evilInput, evilPattern );

            expect( matched ).toBe( false );
            expect( Date.now() - started ).toBeLessThan( 200 );
        });

        it( 'should support allowedHosts entries with ports and normalize Permissions-Policy self token', () =>
        {
            // Hostname with explicit port
            const cfgPort = { allowedHosts : [ 'example.com:8080', '[::1]:3000', '.sub.org:8443' ] };
            expect( isHostAllowed( 'example.com:8080', cfgPort )).toBe( true );
            expect( isHostAllowed( 'EXAMPLE.COM:8080', cfgPort )).toBe( true );
            expect( isHostAllowed( 'example.com.:8080', cfgPort )).toBe( true );
            expect( isHostAllowed( 'example.com:9090', cfgPort )).toBe( false );
            expect( isHostAllowed( 'example.com', cfgPort )).toBe( false );

            // IPv6 with explicit port
            expect( isHostAllowed( '[::1]:3000', cfgPort )).toBe( true );
            expect( isHostAllowed( '[::1]:4000', cfgPort )).toBe( false );
            expect( isHostAllowed( '[::1]', cfgPort )).toBe( false );

            // Wildcard suffix with explicit port
            expect( isHostAllowed( 'api.sub.org:8443', cfgPort )).toBe( true );
            expect( isHostAllowed( 'sub.org:8443', cfgPort )).toBe( true );
            expect( isHostAllowed( 'api.sub.org:9000', cfgPort )).toBe( false );

            // Permissions-Policy RFC 8941 Structured Fields: `'self'` -> `self`
            const secHeaders = generateSecurityHeaders({
                permissionsPolicy : {
                    geolocation : [ "'self'" ],
                    camera      : "'self'",
                    microphone  : []
                }
            });
            expect( secHeaders['Permissions-Policy']).toBe( 'geolocation=(self), camera=(self), microphone=()' );

            // parseSize rejects negative/non-finite numbers and safely handles > 256 unique strings
            expect(() => parseSize( -10 )).toThrow( /Invalid size format/ );
            expect(() => parseSize( Number.NaN )).toThrow( /Invalid size format/ );
            expect(() => parseSize( Infinity )).toThrow( /Invalid size format/ );

            for( let i = 1; i <= 300; i++ )
            {
                expect( parseSize( `${i}b` )).toBe( i );
            }
        });

        it( 'should safely handle zero and negative windows in RateLimiter without NaN Retry-After or blocking all traffic', () =>
        {
            expect( parseWindow( 0 )).toBe( 60000 );
            expect( parseWindow( '0s' )).toBe( 60000 );
            expect( parseWindow( '0m' )).toBe( 60000 );
            expect( parseWindow( -5000 )).toBe( 60000 );
            expect( parseWindow( Number.NaN )).toBe( 60000 );
            expect( parseWindow( Infinity )).toBe( 60000 );

            const limiter = new RateLimiter();

            for( const win of [ 0, '0s', -100 ] as const )
            {
                for( const strategy of [ 'fixed', 'sliding' ] as const )
                {
                    const key = `/w-${String( win )}-${strategy}`;
                    const r1 = limiter.consume( '127.0.0.1', key, { max : 1, window : win, strategy });
                    const r2 = limiter.consume( '127.0.0.1', key, { max : 1, window : win, strategy });

                    expect( r1.allowed ).toBe( true );
                    expect( r1.retryAfter ).toBe( 0 );
                    expect( r2.allowed ).toBe( false );
                    expect( Number.isFinite( r2.retryAfter )).toBe( true );
                    expect( r2.retryAfter ).toBeGreaterThanOrEqual( 1 );
                }
            }

            // Cap windowCache cleanly over > 256 unique window strings
            for( let i = 1; i <= 300; i++ )
            {
                expect( parseWindow( `${i}s` )).toBe( i * 1000 );
            }
        });

        it( 'should reject malformed Content-Length bypass in requestLikelyHasBody and cancel Slowloris readRawBody on AbortSignal', async () =>
        {
            // Malformed Content-Length like '0abc' must NOT return false
            expect( requestLikelyHasBody({
                headers : { 'content-length' : '0abc' }
            })).toBe( true );
            expect( requestLikelyHasBody({
                headers : { 'content-length' : '0abc', 'transfer-encoding' : 'chunked' }
            })).toBe( true );
            expect( requestLikelyHasBody({
                headers : { 'content-length' : '-1' }
            })).toBe( true );
            expect( requestLikelyHasBody({
                headers : { 'content-length' : '0' }
            })).toBe( false );

            // Slowloris stream aborted mid-read cancels the stream and rejects with 408 AbortError
            let cancelled = false;
            const slowStream = new ReadableStream<Uint8Array>({
                start( controller )
                {
                    controller.enqueue( new TextEncoder().encode( 'part1' ));
                },
                cancel()
                {
                    cancelled = true;
                }
            });
            const ac = new AbortController();
            const req = {
                headers     : new Headers(),
                body        : slowStream,
                arrayBuffer : async () => new ArrayBuffer( 0 )
            };

            const pending = readRawBody( req, { maxBodySize : '1mb' }, ac.signal );
            setTimeout(() => ac.abort(), 15 );

            await expect( pending ).rejects.toMatchObject({ status : 408, name : 'AbortError' });
            expect( cancelled ).toBe( true );

            // Already-aborted req.signal rejects immediately
            const abortedAc = new AbortController();
            abortedAc.abort();
            await expect( readRawBody({
                headers     : new Headers(),
                signal      : abortedAc.signal,
                body        : null,
                arrayBuffer : async () => new ArrayBuffer( 0 )
            })).rejects.toMatchObject({ status : 408, name : 'AbortError' });
        });

        it( 'should recursively strip nested stack and debug keys in clientErrorBody with cycle and depth guards', () =>
        {
            // Nested objects and arrays
            const nestedErr = {
                status : 500,
                data   : {
                    error : 'failed',
                    stack : 'top-stack',
                    debug : { sql : 'SELECT 1' },
                    cause : {
                        message  : 'inner',
                        stack    : 'inner-stack',
                        debug    : { trace : 'abc' },
                        password : 'pw'
                    },
                    errors : [
                        { field : 'a', stack : 'item-stack', debug : 'item-debug' }
                    ]
                }
            };

            expect( clientErrorBody( nestedErr, 500 )).toEqual({
                error  : 'failed',
                cause  : { message : 'inner', password : REDACTED },
                errors : [ { field : 'a' } ]
            });

            // 4xx strips nested stack everywhere
            expect( clientErrorBody( nestedErr, 400 )).toEqual({
                error  : 'failed',
                debug  : { sql : 'SELECT 1' },
                cause  : { message : 'inner', debug : { trace : 'abc' }, password : REDACTED },
                errors : [ { field : 'a', debug : 'item-debug' } ]
            });

            // Operator logs still preserve top-level stack
            expect( errorLogFields({ message : 'm', stack : 'trace-line', status : 500 }).stack ).toBe( 'trace-line' );

            // Cycle + depth guard
            const cyclic: Record<string, any> = { stack : 'strip-me', ok : true };
            cyclic.self = cyclic;
            const cleanedCycle = clientErrorBody({ status : 500, data : cyclic }, 500 );
            expect( cleanedCycle ).toEqual({ ok : true, self : '[Circular]' });

            let deep: Record<string, any> = { leaf : 'ok', stack : 'deep-stack' };

            for( let i = 0; i < 40; i++ )
            {
                deep = { child : deep };
            }

            const cleanedDeep = clientErrorBody({ status : 500, data : deep }, 500 );
            expect( JSON.stringify( cleanedDeep )).toContain( '[MaxDepth]' );
            expect( JSON.stringify( cleanedDeep )).not.toContain( 'deep-stack' );
        });

        it( 'should parse RFC 9110 tchar header names and avoid prototype pollution in parseHeaders', () =>
        {
            // Arrange — headers containing `.`, `+`, `!`, `$`, `~` followed by Content-Disposition
            const block = [
                'X-Custom.Name+v1: alpha',
                'X-Trace!#$%&*~^`: beta',
                '__proto__: polluted',
                'Content-Disposition: form-data; name="field"',
                ''
            ].join( '\r\n' );

            // Act
            const headers = parseHeaders( block );

            // Assert
            expect( Object.getPrototypeOf( headers )).toBeNull();
            expect( headers['x-custom.name+v1']).toBe( 'alpha' );
            expect( headers['x-trace!#$%&*~^`']).toBe( 'beta' );
            expect( headers['content-disposition']).toBe( 'form-data; name="field"' );
            expect(({} as any ).polluted ).toBeUndefined();
        });

        it( 'should keep pathMatcher param indices aligned when custom param regexes contain capturing groups', () =>
        {
            // Positional capturing groups inside custom param regex
            const m1 = pathMatcher<{ code : string, tail : string }>( '/items/:code((ab)+)/:tail' );
            const r1 = m1( '/items/abab/end' );
            expect( r1 ).toEqual({
                path   : '/items/abab/end',
                params : { code : 'abab', tail : 'end' }
            });

            // Named capturing group inside custom param regex
            const m2 = pathMatcher<{ env : string, id : string }>( '/:env((?<g>dev|prod))/:id(\\d+)' );
            const r2 = m2( '/prod/42' );
            expect( r2 ).toEqual({
                path   : '/prod/42',
                params : { env : 'prod', id : '42' }
            });

            // Character class with literal `(` and lookahead preserved
            const m3 = pathMatcher<{ a : string, b : string }>( '/:a([a(b)]+)/:b((?=ok)[a-z]+)' );
            const r3 = m3( '/a(b/okay' );
            expect( r3 ).toEqual({
                path   : '/a(b/okay',
                params : { a : 'a(b', b : 'okay' }
            });
        });

        it( 'should parse and revive via targeted @webergency-utils/typechecker/runtime/parse subpath in reviver.ts', () =>
        {
            const reviver = ( k: string, v: any ) => ( k === 'n' ? Number( v ) : v );

            expect( parseAnyJson( '{"n":"42","s":"hi"}', reviver )).toEqual({ n : 42, s : 'hi' });
            expect( parseAnyQuery( '?n=7&user[name]=Ada', reviver )).toEqual({ n : 7, user : { name : 'Ada' } });
            expect( reviveAny({ n : '3' }, reviver )).toEqual({ n : 3 });
        });
    });
});
