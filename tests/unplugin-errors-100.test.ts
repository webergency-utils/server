import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, afterAll } from 'vitest';

let printMode: 'diag' | 'boom' = 'diag';

vi.mock( '@webergency-utils/typechecker/ts-compat', async () =>
{
    const actual = await vi.importActual<typeof import( '@webergency-utils/typechecker/ts-compat' )>( '@webergency-utils/typechecker/ts-compat' );

    return {
        ...actual,
        createCompatSession : ( opts: any ) =>
        {
            const real = actual.createCompatSession( opts );

            return {
                ...real,
                printFile : () =>
                {
                    if( printMode === 'diag' )
                    {
                        throw new ServerDiagnosticError([{ code : 99999, messageText : 'no-loc' }]);
                    }

                    throw new Error( 'print-boom' );
                }
            };
        }
    };
});

import { serverEsbuild, ServerDiagnosticError } from '../src/compiler/unplugin.js';

const tempDirs: string[] = [];

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

describe( 'unplugin esbuild error branches', () =>
{
    it( 'covers toEsbuildError without file/start and non-ServerDiagnosticError rethrow', () =>
    {
        const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-unp-err-' ));
        tempDirs.push( dir );
        const f = path.join( dir, 'a.ts' );
        fs.writeFileSync( f, [
            "import { Controller, Get } from '@webergency-utils/server';",
            "@Controller( '/a' )",
            'export class A { @Get( "/" ) ok() { return 1; } }'
        ].join( '\n' ), 'utf8' );

        let onLoadCb: (( args: { path : string }) => any ) | undefined;
        let onDisposeCb: (() => void ) | undefined;
        const fakeBuild = {
            onLoad    : ( _opts: any, cb: ( args: { path : string }) => any ) => { onLoadCb = cb },
            onDispose : ( cb: () => void ) => { onDisposeCb = cb }
        };

        printMode = 'diag';
        const p1 = serverEsbuild({ cwd : dir });
        p1.setup( fakeBuild );
        const errRes = onLoadCb!({ path : f });
        expect( errRes?.errors?.[0]?.location ).toBeUndefined();
        expect( errRes?.errors?.[0]?.text ).toContain( 'TS99999' );
        onDisposeCb?.();

        printMode = 'boom';
        const p2 = serverEsbuild({ cwd : dir });
        p2.setup( fakeBuild );
        expect(() => onLoadCb!({ path : f })).toThrow( 'print-boom' );
        onDisposeCb?.();
    });
});
