import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, afterAll } from 'vitest';

vi.mock( 'node:fs', async () =>
{
    const actual = await vi.importActual<typeof import( 'node:fs' )>( 'node:fs' );

    return {
        ...actual,
        constants : {
            ...actual.constants,
            O_NOFOLLOW : 0
        }
    };
});

import { UploadedFile } from '../src/helpers/multipart.js';

const tempDirs: string[] = [];

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

describe( 'UploadedFile.saveTo when O_NOFOLLOW is unavailable (Windows fallback)', () =>
{
    it( 'rejects symbolic links via lstatSync and allows regular/new targets', async () =>
    {
        // Arrange
        const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-mp-nofollow-' ));
        tempDirs.push( dir );
        const realTarget = path.join( dir, 'real.txt' );
        const linkPath = path.join( dir, 'link.txt' );
        const newPath = path.join( dir, 'fresh.txt' );
        fs.writeFileSync( realTarget, 'hello', 'utf8' );
        fs.symlinkSync( realTarget, linkPath );

        // Act / Assert — symlink rejected with ELOOP
        const fLink = new UploadedFile( 'f', 'a.txt', 'text/plain', {});
        expect(() => fLink.save( linkPath )).toThrow( 'Upload target must not be a symbolic link' );

        // Act / Assert — regular/new target succeeds
        const fFresh = new UploadedFile( 'f', 'b.txt', 'text/plain', {});
        fFresh.save( newPath );
        await fFresh.write( Buffer.from( 'ok' ));
        await fFresh.end();
        expect( fs.readFileSync( newPath, 'utf8' )).toBe( 'ok' );
    });
});
