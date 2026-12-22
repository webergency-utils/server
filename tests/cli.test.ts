import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';

const root = path.resolve( path.dirname( fileURLToPath( import.meta.url )), '..' );
const cliPath = path.join( root, 'dist/compiler/cli.js' );
const tempDirs: string[] = [];

function makeTempProject( files: Record<string, string>, extraOptions: Record<string, unknown> = {}): { dir : string, tsconfigPath : string }
{
    const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-cli-' ));
    tempDirs.push( dir );

    const tsconfigPath = path.join( dir, 'tsconfig.json' );
    const tcRoot = path.join( root, 'node_modules/@webergency-utils/typechecker' );
    fs.mkdirSync( path.join( dir, 'node_modules/@webergency-utils' ), { recursive : true });
    fs.symlinkSync( tcRoot, path.join( dir, 'node_modules/@webergency-utils/typechecker' ), 'dir' );
    fs.symlinkSync( root, path.join( dir, 'node_modules/@webergency-utils/server' ), 'dir' );
    fs.symlinkSync(
        path.join( root, 'node_modules/@types' ),
        path.join( dir, 'node_modules/@types' ),
        'dir'
    );

    fs.writeFileSync( tsconfigPath, JSON.stringify({
        compilerOptions : {
            target                 : 'ES2022',
            module                 : 'NodeNext',
            moduleResolution       : 'NodeNext',
            strict                 : true,
            skipLibCheck           : true,
            experimentalDecorators : true,
            rootDir                : './src',
            outDir                 : './dist',
            ...extraOptions
        },
        include : [ 'src/**/*.ts' ]
    }, null, 2 ), 'utf8' );

    for( const [ rel, content ] of Object.entries( files ))
    {
        const full = path.join( dir, rel );
        fs.mkdirSync( path.dirname( full ), { recursive : true });
        fs.writeFileSync( full, content, 'utf8' );
    }

    return { dir, tsconfigPath };
}

function runCli( args: string[], cwd?: string )
{
    return spawnSync( process.execPath, [ cliPath, ...args ], {
        cwd      : cwd ?? root,
        encoding : 'utf8'
    });
}

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

describe( 'webergency-tsc CLI', () =>
{
    it( 'prints help with static-check and watch flags', () =>
    {
        const res = runCli([ '--help' ]);
        expect( res.status ).toBe( 0 );
        expect( res.stderr ).toContain( '--watch' );
        expect( res.stderr ).toContain( '--no-static-checks' );
        expect( res.stderr ).toContain( '--static-check-severity' );
    });

    it( 'fails with TS90001 on static constraint violations by default', () =>
    {
        const { tsconfigPath } = makeTempProject({
            'src/index.ts' : [
                "import { constraint } from '@webergency-utils/typechecker';",
                'export const age: number & constraint.Minimum<18> = 5;'
            ].join( '\n' )
        });

        const res = runCli([ '-p', tsconfigPath, '--noEmit' ]);
        expect( res.status ).toBe( 1 );
        expect( res.stderr ).toContain( 'TS90001' );
        expect( res.stderr ).toContain( 'Minimum<18>' );
    });

    it( 'exits 0 with warning when --static-check-severity warning is used', () =>
    {
        const { tsconfigPath } = makeTempProject({
            'src/index.ts' : [
                "import { constraint } from '@webergency-utils/typechecker';",
                'export const age: number & constraint.Minimum<18> = 5;'
            ].join( '\n' )
        });

        const res = runCli([ '-p', tsconfigPath, '--noEmit', '--static-check-severity', 'warning' ]);
        expect( res.status ).toBe( 0 );
        expect( res.stderr ).toContain( 'warning' );
        expect( res.stderr ).toContain( 'TS90001' );
    });

    it( 'omits TS90001 and exits 0 when --no-static-checks is passed', () =>
    {
        const { tsconfigPath } = makeTempProject({
            'src/index.ts' : [
                "import { constraint } from '@webergency-utils/typechecker';",
                'export const age: number & constraint.Minimum<18> = 5;'
            ].join( '\n' )
        });

        const res = runCli([ '-p', tsconfigPath, '--noEmit', '--no-static-checks' ]);
        expect( res.status ).toBe( 0 );
        expect( res.stderr ).not.toContain( 'TS90001' );
    });

    it( 'rejects invalid --static-check-severity values', () =>
    {
        const res = runCli([ '--static-check-severity', 'fatal' ]);
        expect( res.status ).toBe( 1 );
        expect( res.stderr ).toContain( 'Invalid --static-check-severity' );
    });

    it( 'rebuilds AOT output and reports static constraint violations incrementally in --watch mode', async () =>
    {
        const { dir, tsconfigPath } = makeTempProject({
            'src/ctrl.ts' : [
                "import { Controller, Get } from '@webergency-utils/server';",
                "import { constraint } from '@webergency-utils/typechecker';",
                "@Controller( '/v1' )",
                'export class PingController',
                '{',
                '    @Get( \'/ping\' )',
                '    ping(): string',
                '    {',
                '        const n: number & constraint.Minimum<1> = 2;',
                '        return String( n );',
                '    }',
                '}'
            ].join( '\n' )
        });

        const emittedFile = path.join( dir, 'dist/ctrl.js' );
        const ctrlFile = path.join( dir, 'src/ctrl.ts' );

        const child = spawn( process.execPath, [ cliPath, '-w', '-p', tsconfigPath ], {
            cwd   : dir,
            stdio : [ 'ignore', 'pipe', 'pipe' ]
        });

        let stdout = '';
        let stderr = '';
        child.stdout.on( 'data', ( chunk ) => { stdout += chunk.toString() });
        child.stderr.on( 'data', ( chunk ) => { stderr += chunk.toString() });

        const countOccurrences = ( text: string, needle: string ) =>
            text.split( needle ).length - 1;

        const waitFor = ( predicate: () => boolean, label: string, timeoutMs = 15000 ): Promise<void> =>
            new Promise(( resolve, reject ) =>
            {
                const deadline = Date.now() + timeoutMs;
                const tick = () =>
                {
                    if( predicate()){ return resolve() }

                    if( Date.now() > deadline )
                    {
                        return reject( new Error( `Timed out waiting for ${label}.\nstdout:\n${stdout}\nstderr:\n${stderr}` ));
                    }

                    setTimeout( tick, 50 );
                };
                tick();
            });

        try
        {
            await waitFor(() => stdout.includes( 'Found 0 errors. Watching for file changes.' ), 'initial watch emit' );
            expect( fs.existsSync( emittedFile )).toBe( true );
            const initialJs = fs.readFileSync( emittedFile, 'utf8' );
            expect( initialJs ).toMatch( /Symbol\.for\(["']webergency\.server\.controller["']\)/ );
            expect( initialJs ).toContain( '/v1/ping' );

            // Modify route path -> should rebuild cleanly without looping on dist/ writes
            fs.writeFileSync( ctrlFile, [
                "import { Controller, Get } from '@webergency-utils/server';",
                "import { constraint } from '@webergency-utils/typechecker';",
                "@Controller( '/v2' )",
                'export class PingController',
                '{',
                '    @Get( \'/pong\' )',
                '    ping(): string',
                '    {',
                '        const n: number & constraint.Minimum<1> = 2;',
                '        return String( n );',
                '    }',
                '}'
            ].join( '\n' ), 'utf8' );

            await waitFor(() => countOccurrences( stdout, 'Found 0 errors. Watching for file changes.' ) >= 2, 'second clean emit' );
            const updatedJs = fs.readFileSync( emittedFile, 'utf8' );
            expect( updatedJs ).toContain( '/v2/pong' );

            // Wait briefly and verify outDir emit did not cause a rebuild storm
            const countAfterUpdate = countOccurrences( stdout, 'Found 0 errors. Watching for file changes.' );
            await new Promise( r => setTimeout( r, 250 ));
            expect( countOccurrences( stdout, 'Found 0 errors. Watching for file changes.' )).toBe( countAfterUpdate );

            // Introduce static constraint violation -> incremental watch reports TS90001
            fs.writeFileSync( ctrlFile, [
                "import { Controller, Get } from '@webergency-utils/server';",
                "import { constraint } from '@webergency-utils/typechecker';",
                "@Controller( '/v2' )",
                'export class PingController',
                '{',
                '    @Get( \'/pong\' )',
                '    ping(): string',
                '    {',
                '        const n: number & constraint.Minimum<10> = 2;',
                '        return String( n );',
                '    }',
                '}'
            ].join( '\n' ), 'utf8' );

            await waitFor(() => stdout.includes( 'Found 1 error. Watching for file changes.' ), 'static violation rebuild' );
            expect( stderr ).toContain( 'TS90001' );
        }
        finally
        {
            const exitPromise = new Promise<{ code : number | null, signal : NodeJS.Signals | null }>(( resolve ) =>
            {
                if( child.exitCode !== null || child.signalCode !== null )
                {
                    return resolve({ code : child.exitCode, signal : child.signalCode });
                }

                child.once( 'exit', ( code, signal ) => resolve({ code, signal }));
            });
            child.kill( 'SIGTERM' );
            const exited = await exitPromise;
            expect( exited.code === 0 || exited.signal === 'SIGTERM' ).toBe( true );
        }
    });
});
