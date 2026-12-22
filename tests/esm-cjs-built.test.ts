import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve( path.dirname( fileURLToPath( import.meta.url )), '..' );
const require = createRequire( import.meta.url );
const hasDist = fs.existsSync( path.join( root, 'dist/index.js' ))
    && fs.existsSync( path.join( root, 'dist/index.cjs' ));

describe.skipIf( !hasDist )( 'Built ESM and CJS dual artifacts', () =>
{
    const files =
    [
        'dist/index.js',
        'dist/index.cjs',
        'dist/index.d.ts',
        'dist/index.d.cts',
        'dist/compiler/transformer.js',
        'dist/compiler/transformer.cjs',
        'dist/compiler/transformer.d.ts',
        'dist/compiler/transformer.d.cts',
        'dist/compiler/register.js',
        'dist/compiler/register.cjs',
        'dist/compiler/register.d.ts',
        'dist/compiler/register.d.cts',
        'dist/compiler/cli.js',
        'dist/compiler/cli.cjs',
        'dist/compiler/cli.d.ts',
        'dist/compiler/cli.d.cts',
        'dist/compiler/unplugin.js',
        'dist/compiler/unplugin.cjs',
        'dist/compiler/unplugin.d.ts',
        'dist/compiler/unplugin.d.cts',
        'dist/compiler/vite.js',
        'dist/compiler/vite.cjs',
        'dist/compiler/vite.d.ts',
        'dist/compiler/vite.d.cts',
        'dist/compiler/rollup.js',
        'dist/compiler/rollup.cjs',
        'dist/compiler/rollup.d.ts',
        'dist/compiler/rollup.d.cts',
        'dist/compiler/esbuild.js',
        'dist/compiler/esbuild.cjs',
        'dist/compiler/esbuild.d.ts',
        'dist/compiler/esbuild.d.cts',
        'dist/compiler/webpack.js',
        'dist/compiler/webpack.cjs',
        'dist/compiler/webpack.d.ts',
        'dist/compiler/webpack.d.cts',
        'dist/compiler/webpack-loader.js',
        'dist/compiler/webpack-loader.cjs',
        'dist/compiler/webpack-loader.d.ts',
        'dist/compiler/webpack-loader.d.cts'
    ];

    it( 'emits ESM (.js) and CJS (.cjs) artifacts for public entry points', () =>
    {
        for( const file of files )
        {
            expect( fs.existsSync( path.join( root, file )), `Expected ${file}` ).toBe( true );
        }
    });

    it( 'does not publish a /testing entry', () =>
    {
        expect( fs.existsSync( path.join( root, 'dist/testing.js' ))).toBe( false );
        expect( fs.existsSync( path.join( root, 'dist/testing.cjs' ))).toBe( false );
    });

    it( 'requires CommonJS dist/index.cjs successfully', () =>
    {
        const indexCjs = require( path.join( root, 'dist/index.cjs' ));

        expect( indexCjs ).toBeDefined();
        expect( typeof indexCjs.Server ).toBe( 'function' );
        expect( typeof indexCjs.Controller ).toBe( 'function' );
    });

    it( 'requires CommonJS dist/compiler/transformer.cjs successfully', () =>
    {
        const transformerCjs = require( path.join( root, 'dist/compiler/transformer.cjs' ));
        const tf = transformerCjs.default || transformerCjs;

        expect( typeof tf ).toBe( 'function' );
        expect( typeof transformerCjs.createRegistry ).toBe( 'function' );
    });

    it( 'dynamically imports ESM dist/index.js successfully', async () =>
    {
        const indexEsm = await import( path.join( root, 'dist/index.js' ));

        expect( typeof indexEsm.Server ).toBe( 'function' );
        expect( typeof indexEsm.Controller ).toBe( 'function' );
    });

    it( 'exposes the same Server constructor shape over ESM and CJS', async () =>
    {
        const esm = await import( path.join( root, 'dist/index.js' ));
        const cjs = require( path.join( root, 'dist/index.cjs' ));

        expect( esm.Server.name ).toBe( cjs.Server.name );
        expect( Object.keys( esm ).sort()).toEqual( Object.keys( cjs ).sort());
    });

    it( 'typechecks both CJS and ESM consumers under NodeNext', () =>
    {
        const tmpDir = fs.mkdtempSync( path.join( os.tmpdir(), 'webergency-server-nodenext-' ));

        try
        {
            const scopeDir = path.join( tmpDir, 'node_modules', '@webergency-utils' );
            fs.mkdirSync( scopeDir, { recursive : true });
            fs.symlinkSync( root, path.join( scopeDir, 'server' ), 'dir' );
            fs.symlinkSync(
                path.join( root, 'node_modules', '@webergency-utils', 'typechecker' ),
                path.join( scopeDir, 'typechecker' ),
                'dir'
            );
            fs.symlinkSync(
                path.join( root, 'node_modules', '@types' ),
                path.join( tmpDir, 'node_modules', '@types' ),
                'dir'
            );

            const tsPkg = JSON.parse( fs.readFileSync( path.join( root, 'node_modules/typescript/package.json' ), 'utf8' )) as { version : string };
            const isTs7 = Number( tsPkg.version.split( '.' )[0]) >= 7;
            const paths: Record<string, string[]> = {};

            if( isTs7 )
            {
                const ts6Dir = path.join( root, 'node_modules/@typescript/typescript6' );
                fs.mkdirSync( path.join( tmpDir, 'node_modules/@typescript' ), { recursive : true });
                fs.symlinkSync( ts6Dir, path.join( tmpDir, 'node_modules/@typescript/typescript6' ), 'dir' );
                paths.typescript = [ './node_modules/@typescript/typescript6/lib/typescript.d.ts' ];
            }

            fs.writeFileSync(
                path.join( tmpDir, 'tsconfig.json' ),
                JSON.stringify({
                    compilerOptions :
                    {
                        target           : 'ES2022',
                        module           : 'NodeNext',
                        moduleResolution : 'NodeNext',
                        strict           : true,
                        noEmit           : true,
                        skipLibCheck     : false,
                        types            : [ 'node' ],
                        ...( Object.keys( paths ).length > 0 ? { paths } : {})
                    },
                    include : [ 'consumer-cjs.cts', 'consumer-esm.mts' ]
                }, null, 4 )
            );

            fs.writeFileSync(
                path.join( tmpDir, 'consumer-cjs.cts' ),
                [
                    "import server = require( '@webergency-utils/server' );",
                    "import transformer = require( '@webergency-utils/server/transformer' );",
                    "import register = require( '@webergency-utils/server/register' );",
                    "import unplugin = require( '@webergency-utils/server/unplugin' );",
                    "import vite = require( '@webergency-utils/server/vite' );",
                    "import rollup = require( '@webergency-utils/server/rollup' );",
                    "import esbuild = require( '@webergency-utils/server/esbuild' );",
                    "import webpack = require( '@webergency-utils/server/webpack' );",
                    "import wpLoader = require( '@webergency-utils/server/webpack-loader' );",
                    'const instance: server.Server = new server.Server({ port: 0 });',
                    'const reqTypeCheck: server.EndpointRequest | null = null;',
                    'const registry: transformer.ProjectRegistry = transformer.createRegistry();',
                    'const plugin: typeof transformer.default = transformer.default;',
                    'const hooksInstalled: boolean = register.installRegisterHooks();',
                    'const fmt: server.FormatValidator = ( v: unknown ) => typeof v === "string";',
                    'server.registerFormat( "custom-test", fmt );',
                    'const upOpts: unplugin.ServerBundlerOptions = { diagnostics: true };',
                    'void instance; void reqTypeCheck; void registry; void plugin; void hooksInstalled;',
                    'void upOpts; void vite.serverVite; void rollup.serverRollup; void esbuild.serverEsbuild; void webpack.serverWebpack; void wpLoader.default;'
                ].join( '\n' )
            );

            fs.writeFileSync(
                path.join( tmpDir, 'consumer-esm.mts' ),
                [
                    "import { Server, registerFormat, type EndpointRequest, type FormatValidator } from '@webergency-utils/server';",
                    "import plugin, { createRegistry, type ProjectRegistry } from '@webergency-utils/server/transformer';",
                    "import { installRegisterHooks } from '@webergency-utils/server/register';",
                    "import serverPlugin, { type ServerBundlerOptions } from '@webergency-utils/server/unplugin';",
                    "import serverVite from '@webergency-utils/server/vite';",
                    "import serverRollup from '@webergency-utils/server/rollup';",
                    "import serverEsbuild from '@webergency-utils/server/esbuild';",
                    "import serverWebpack from '@webergency-utils/server/webpack';",
                    "import serverWebpackLoader from '@webergency-utils/server/webpack-loader';",
                    'const instance: Server = new Server({ port: 0 });',
                    'const reqTypeCheck: EndpointRequest | null = null;',
                    'const registry: ProjectRegistry = createRegistry();',
                    'const hooksInstalled: boolean = installRegisterHooks();',
                    'const fmt: FormatValidator = ( v: unknown ) => typeof v === "string";',
                    'registerFormat( "custom-test", fmt );',
                    'const upOpts: ServerBundlerOptions = { typechecker: true };',
                    'void instance; void reqTypeCheck; void registry; void plugin; void hooksInstalled;',
                    'void serverPlugin; void serverVite; void serverRollup; void serverEsbuild; void serverWebpack; void serverWebpackLoader; void upOpts;'
                ].join( '\n' )
            );

            const tscBin = path.join( root, 'node_modules', 'typescript', 'bin', 'tsc' );
            const result = spawnSync( process.execPath, [ tscBin, '-p', tmpDir ], {
                cwd      : tmpDir,
                encoding : 'utf8'
            });

            expect( result.status, `${result.stdout}\n${result.stderr}` ).toBe( 0 );
        }
        finally
        {
            fs.rmSync( tmpDir, { recursive : true, force : true });
        }
    });
});
