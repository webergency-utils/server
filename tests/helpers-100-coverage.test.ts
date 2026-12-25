import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it, expect, vi, afterAll } from 'vitest';
import { computeBodyHash } from '../src/helpers/body-hash.js';
import { normalizeIp } from '../src/helpers/client-ip.js';
import { isAllowed } from '../src/helpers/cors.js';
import { redactSecrets } from '../src/helpers/error-response.js';
import {
    mergeFileConfigs,
    resolveMultipartTotalLimit
} from '../src/helpers/file-upload.js';
import { MultipartParser, UploadedFile } from '../src/helpers/multipart.js';
import { RateLimiter } from '../src/helpers/rate-limiter.js';
import { readRawBody } from '../src/helpers/request-reader.js';
import {
    getCompiledAllowedHosts,
    mergeSecurityConfigs,
    generateSecurityHeaders
} from '../src/helpers/security.js';
import { MultiBuffer, WebsocketFrame } from '../src/helpers/ws-frame.js';

const tempDirs: string[] = [];

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

describe( 'helpers 100% coverage', () =>
{
    it( 'body-hash handles Buffer and Uint8Array inputs', () =>
    {
        // Arrange
        const buf = Buffer.from( 'hello', 'utf8' );
        const view = new Uint8Array( buf.buffer, buf.byteOffset, buf.byteLength );

        // Act / Assert
        expect( computeBodyHash( buf, 'sha256' )).toBe( computeBodyHash( view, 'sha256' ));
    });

    it( 'client-ip handles full IPv6 with no zero-run and invalid bracketed suffixes', () =>
    {
        // Act / Assert
        expect( normalizeIp( '2001:db8:1:2:3:4:5:6' )).toBe( '2001:db8:1:2:3:4:5:6' );
        expect( normalizeIp( '[::1]foo' )).toBeNull();
        expect( normalizeIp( '[::1]:99999' )).toBeNull();
        expect( normalizeIp( '[::1]:8080' )).toBe( '::1' );
    });

    it( 'cors wildcard skips trailing asterisks when prefix matches', () =>
    {
        expect( isAllowed( 'https://app.example.com', 'https://app.example.com**' )).toBe( true );
    });

    it( 'error-response leaves binary values untouched when redacting', () =>
    {
        // Arrange
        const buf = Buffer.from( 'secret' );
        const arr = new Uint8Array([ 1, 2, 3 ]);
        const ab = new ArrayBuffer( 4 );

        // Act
        const out = redactSecrets({ buf, arr, ab }) as Record<string, unknown>;

        // Assert
        expect( out.buf ).toBe( buf );
        expect( out.arr ).toBe( arr );
        expect( out.ab ).toBe( ab );
    });

    it( 'file-upload covers unlimited limits, normalizeFileLimit, and mergeFileConfigs edges', () =>
    {
        // Act / Assert
        expect( resolveMultipartTotalLimit( undefined, { maxTotalSize : false })).toBeUndefined();
        expect( resolveMultipartTotalLimit( undefined, { maxTotalSize : 0 })).toBeUndefined();
        expect( resolveMultipartTotalLimit( undefined, { maxFileSize : Infinity, maxFiles : 2 })).toBeUndefined();
        expect( resolveMultipartTotalLimit( undefined, { maxFileSize : Infinity })).toBeUndefined();
        // Trigger resolveCount numeric branch via maxFiles: 3
        expect( resolveMultipartTotalLimit( undefined, { maxFileSize : 100, maxFiles : 3 })).toBeGreaterThan( 300 );

        const base = { dest : '/a', fields : { avatar : { maxFileSize : '1mb' } } };
        expect( mergeFileConfigs([ base, {} ])).toEqual({});
        expect( mergeFileConfigs([ base, { fields : undefined } ])?.fields ).toBeUndefined();
    });

    it( 'rate-limiter resets bucket when windowMs changes for the same key', () =>
    {
        // Arrange
        vi.useFakeTimers();
        vi.setSystemTime( new Date( '2026-01-01T00:00:00.000Z' ));
        const rl = new RateLimiter();

        try
        {
            // Act
            expect( rl.checkLimit( '1.2.3.4', '/x', { max : 1, window : '10s' })).toBe( true );
            expect( rl.checkLimit( '1.2.3.4', '/x', { max : 1, window : '10s' })).toBe( false );
            // Changing windowMs resets the bucket counts
            expect( rl.checkLimit( '1.2.3.4', '/x', { max : 1, window : '20s' })).toBe( true );
        }
        finally
        {
            vi.useRealTimers();
        }
    });

    it( 'request-reader handles pre-aborted signals and mid-stream aborts', async () =>
    {
        // Arrange — pre-aborted signal on readRawBody (with body.cancel)
        const preAc = new AbortController();
        preAc.abort();
        const cancelMock = vi.fn().mockRejectedValue( new Error( 'already closed' ));
        const rawPre = {
            headers : new Headers(),
            body    : { cancel : cancelMock },
            signal  : preAc.signal
        } as any;

        // Act / Assert
        await expect( readRawBody( rawPre )).rejects.toThrow();
        expect( cancelMock ).toHaveBeenCalledTimes( 1 );

        // Pre-aborted signal entering readStreamWithLimit
        const preStreamAc = new AbortController();
        let reads = 0;
        const stream1 = new ReadableStream<Uint8Array>({
            pull( controller )
            {
                reads += 1;
                controller.enqueue( new Uint8Array([ 1 ]));
            }
        });
        const rawMid = {
            headers : new Headers(),
            body    : stream1,
            signal  : {
                get aborted() { return reads > 0 },
                addEventListener    : () => {},
                removeEventListener : () => {}
            }
        } as any;
        await expect( readRawBody( rawMid )).rejects.toThrow();

        // Abort before/during read() inside readStreamWithLimit
        const midAc = new AbortController();
        const stream2 = new ReadableStream<Uint8Array>({
            pull( controller )
            {
                midAc.abort();
                controller.enqueue( new Uint8Array([ 1, 2 ]));
            }
        });
        await expect( readRawBody({ headers : new Headers(), body : stream2, signal : midAc.signal } as any )).rejects.toThrow();

        // Abort directly after first read() resolves
        const afterAc = new AbortController();
        let pulls = 0;
        const stream3 = new ReadableStream<Uint8Array>({
            pull( controller )
            {
                pulls += 1;

                if( pulls === 1 )
                {
                    controller.enqueue( new Uint8Array([ 1 ]));
                }
                else
                {
                    afterAc.abort();
                    controller.close();
                }
            }
        });
        await expect( readRawBody({ headers : new Headers(), body : stream3, signal : afterAc.signal } as any )).rejects.toThrow();
    });

    it( 'security handles empty/true allowedHosts, invalid ports, merged cache eviction, and unsafe permissionsPolicy', () =>
    {
        // allowedHosts empty/true
        expect( getCompiledAllowedHosts({ allowedHosts : [] })).toBeUndefined();
        expect( getCompiledAllowedHosts({ allowedHosts : true })).toBeUndefined();
        expect( getCompiledAllowedHosts({ allowedHosts : [ 'a:b:c', 'example.com:99999', 'ok.example.com:8080' ] })).toBeDefined();

        // Trigger LRU eviction on merged pair cache (> 256 entries)
        const base = { allowedHosts : [ 'base.example.com' ] };

        for( let i = 0; i < 300; i++ )
        {
            mergeSecurityConfigs([ base, { allowedHosts : [ `h${i}.example.com` ] } ]);
        }

        // permissionsPolicy unsafe characters branch
        const headers = generateSecurityHeaders({
            permissionsPolicy : { camera : [ 'self,bad' ] }
        } as any );
        expect( headers['Permissions-Policy']).toBeUndefined();
    });

    it( 'ws-frame copies Uint8Array and ArrayBuffer when masking and stringifies non-binary payloads', () =>
    {
        // Arrange
        const tx = new MultiBuffer();
        const u8 = new Uint8Array([ 1, 2, 3, 4 ]);
        const ab = new Uint8Array([ 5, 6, 7, 8 ]).buffer;

        // Act
        WebsocketFrame.write( tx, u8 as any, { mask : true });
        WebsocketFrame.write( tx, ab as any, { mask : true });
        WebsocketFrame.write( tx, 123 as any, { mask : false });

        // Assert
        expect( tx.length ).toBeGreaterThan( 0 );
        // Original Uint8Array must remain unmutated
        expect([ ...u8 ]).toEqual([ 1, 2, 3, 4 ]);
    });

    it( 'multipart covers openSync fallback, stream backpressure/error/close races, preamble limit, and field limit', async () =>
    {
        // openSync ENOENT fallback to createWriteStream
        const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-mp100-' ));
        tempDirs.push( dir );
        const fFallback = new UploadedFile( 'f', 'a.txt', 'text/plain', {});
        fFallback.save( path.join( dir, 'no-such-dir', 'a.txt' ));
        expect( fFallback.path ).toContain( 'no-such-dir' );
        // Wait for error event on fallback stream so it does not leak
        await new Promise(( r ) => setTimeout( r, 30 ));
        await fFallback.end().catch(() => {});

        // write() when backpressure + this.error set before calling write()
        const fErrWrite = new UploadedFile( 'f', 'e.txt', 'text/plain', {});
        const fakeStream1 = new Writable({ write( _c, _e, cb ) { cb() } });
        ( fakeStream1 as any ).write = () =>
        {
            ( fErrWrite as any ).error = new Error( 'disk-full' );

            return false;
        };
        ( fErrWrite as any ).writeStream = fakeStream1;
        // Wait: write() returns Promise only if size <= maxFileSize; ensure chunk is non-empty Buffer
        ( fErrWrite as any ).fileMode = 'disk';
        const pErr = fErrWrite.write( Buffer.from( 'x' ));
        await expect( pErr ).rejects.toThrow( 'disk-full' );

        // write() when backpressure + stream already destroyed
        const fDestroyedWrite = new UploadedFile( 'f', 'd.txt', 'text/plain', {});
        const fakeStream2 = new Writable({ write( _c, _e, cb ) { cb() } });
        fakeStream2.destroy();
        ( fakeStream2 as any ).write = () => false;
        ( fDestroyedWrite as any ).fileMode = 'disk';
        ( fDestroyedWrite as any ).writeStream = fakeStream2;
        expect( await fDestroyedWrite.write( Buffer.from( 'x' ))).toBeUndefined();

        // write() when backpressure + close fires with this.error set
        const fCloseErrWrite = new UploadedFile( 'f', 'ce.txt', 'text/plain', {});
        const fakeStream3 = new Writable({ write( _c, _e, cb ) { cb() } });
        ( fakeStream3 as any ).write = () =>
        {
            queueMicrotask(() =>
            {
                ( fCloseErrWrite as any ).error = new Error( 'closed-with-err' );
                fakeStream3.emit( 'close' );
            });

            return false;
        };
        ( fCloseErrWrite as any ).fileMode = 'disk';
        ( fCloseErrWrite as any ).writeStream = fakeStream3;
        await expect( fCloseErrWrite.write( Buffer.from( 'x' ))).rejects.toThrow( 'closed-with-err' );

        // end() when stream already destroyed
        const fEndDestroyed = new UploadedFile( 'f', 'ed.txt', 'text/plain', {});
        const fakeStream4 = new Writable({ write( _c, _e, cb ) { cb() } });
        fakeStream4.destroy();
        ( fEndDestroyed as any ).writeStream = fakeStream4;
        await expect( fEndDestroyed.end()).resolves.toBeUndefined();

        // end() when error event fires before end callback
        const fEndErr = new UploadedFile( 'f', 'ee.txt', 'text/plain', {});
        const fakeStream5 = new Writable({ write( _c, _e, cb ) { cb() } });
        ( fakeStream5 as any ).end = () =>
        {
            queueMicrotask(() => fakeStream5.emit( 'error', new Error( 'end-err' )));
        };
        ( fEndErr as any ).writeStream = fakeStream5;
        await expect( fEndErr.end()).rejects.toThrow( 'end-err' );

        // end() when close event fires before end callback (success)
        const fEndCloseOk = new UploadedFile( 'f', 'eco.txt', 'text/plain', {});
        const fakeStream6 = new Writable({ write( _c, _e, cb ) { cb() } });
        ( fakeStream6 as any ).end = () =>
        {
            queueMicrotask(() => fakeStream6.emit( 'close' ));
        };
        ( fEndCloseOk as any ).writeStream = fakeStream6;
        await expect( fEndCloseOk.end()).resolves.toBeUndefined();

        // end() when close event fires before end callback (with error)
        const fEndCloseErr = new UploadedFile( 'f', 'ece.txt', 'text/plain', {});
        const fakeStream7 = new Writable({ write( _c, _e, cb ) { cb() } });
        ( fakeStream7 as any ).end = () =>
        {
            queueMicrotask(() =>
            {
                ( fEndCloseErr as any ).error = new Error( 'close-err' );
                fakeStream7.emit( 'close' );
            });
        };
        ( fEndCloseErr as any ).writeStream = fakeStream7;
        await expect( fEndCloseErr.end()).rejects.toThrow( 'close-err' );

        // end() when this.error is set before end callback executes
        const fEndCbErr = new UploadedFile( 'f', 'ecbe.txt', 'text/plain', {});
        const fakeStream8 = new Writable({ write( _c, _e, cb ) { cb() } });
        ( fakeStream8 as any ).end = ( cb?: () => void ) =>
        {
            ( fEndCbErr as any ).error = new Error( 'cb-err' );
            cb?.();
        };
        ( fEndCbErr as any ).writeStream = fakeStream8;
        await expect( fEndCbErr.end()).rejects.toThrow( 'cb-err' );

        // Multipart preamble > maxFieldSize (must pass non-empty preamble followed by CRLF--boundary)
        const pPreamble = new MultipartParser( 'boundary', { maxFieldSize : 5 });
        const preambleBody = Buffer.from( '1234567890\r\n--boundary\r\nContent-Disposition: form-data; name="a"\r\n\r\nx\r\n--boundary--\r\n', 'utf8' );
        pPreamble.append( preambleBody );
        await expect( pPreamble.parse()).rejects.toThrow( 'Multipart preamble too large' );

        // Nested multipart/mixed field value > maxFieldSize
        const pNested = new MultipartParser( 'outer', { maxFieldSize : 5 });
        const nestedBody = Buffer.from(
            '--outer\r\n'
            + 'Content-Disposition: form-data; name="files"\r\n'
            + 'Content-Type: multipart/mixed; boundary=inner\r\n\r\n'
            + '--inner\r\nContent-Disposition: attachment; filename="a.txt"\r\n\r\n1234567890\r\n--inner--\r\n'
            + '\r\n--outer--\r\n',
            'utf8'
        );
        pNested.append( nestedBody );
        await expect( pNested.parse()).rejects.toThrow( 'Field value too large' );
    });
});
