import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, afterAll } from 'vitest';

const disposeMock = vi.fn();

vi.mock( '@webergency-utils/typechecker/ts-compat', async () =>
{
    const actual = await vi.importActual<typeof import( '@webergency-utils/typechecker/ts-compat' )>( '@webergency-utils/typechecker/ts-compat' );

    return {
        ...actual,
        createCompatSession : ( opts: any ) =>
        {
            const realSession = actual.createCompatSession( opts );

            return {
                ...realSession,
                createProgram : ( progOpts: any ) =>
                {
                    const prog = realSession.createProgram( progOpts );

                    return {
                        ...prog,
                        isTs7   : true,
                        dispose : disposeMock,
                        getSourceFile( fileName: string )
                        {
                            return prog.getSourceFile( fileName );
                        },
                        getSourceFileNames()
                        {
                            return prog.getSourceFileNames();
                        }
                    };
                }
            };
        }
    };
});

import { createServerBundlerTransformer } from '../src/compiler/unplugin.js';

const tempDirs: string[] = [];

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

describe( 'unplugin TS 7.1+ program disposal', () =>
{
    it( 'should dispose previous TS 7.1 program when invalidated and recreated', () =>
    {
        // Arrange
        const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-unplugin-ts7-' ));
        tempDirs.push( dir );
        const filePath = path.join( dir, 'ctrl.ts' );
        const code = [
            "import { Controller, Get } from '@webergency-utils/server';",
            "@Controller( '/x' )",
            'export class XController { @Get( "/" ) index() { return 1; } }'
        ].join( '\n' );
        fs.writeFileSync( filePath, code, 'utf8' );
        disposeMock.mockClear();

        const controller = createServerBundlerTransformer({ cwd : dir });

        // Act
        try
        {
            controller.transform( code, filePath );
            controller.invalidate( filePath );
            controller.transform( code, filePath );
        }
        finally
        {
            controller.dispose?.();
        }

        // Assert
        expect( disposeMock ).toHaveBeenCalledTimes( 2 );
    });
});
