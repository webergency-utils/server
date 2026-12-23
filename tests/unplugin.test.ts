import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { describe, it, expect, afterAll } from 'vitest';
import {
    ServerDiagnosticError,
    createServerBundlerTransformer,
    getServerWebpackController,
    serverEsbuild,
    serverPlugin,
    serverRollup,
    serverVite,
    serverWebpack,
    shouldTransformServerFile,
    unregisterServerWebpackController
} from '../src/compiler/unplugin.js';
import serverWebpackLoader from '../src/compiler/webpack-loader.js';

const root = path.resolve( path.dirname( fileURLToPath( import.meta.url )), '..' );
const serverEntry = path.join( root, 'src/index.ts' ).replace( /\\/g, '/' );
const tempDirs: string[] = [];

function makeTempProject( files: Record<string, string> ): { dir : string, tsconfigPath : string }
{
    const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-unplugin-' ));
    tempDirs.push( dir );

    const tcRoot = path.join( root, 'node_modules/@webergency-utils/typechecker' );
    fs.mkdirSync( path.join( dir, 'node_modules/@webergency-utils' ), { recursive : true });
    fs.symlinkSync( tcRoot, path.join( dir, 'node_modules/@webergency-utils/typechecker' ), 'dir' );
    fs.symlinkSync( root, path.join( dir, 'node_modules/@webergency-utils/server' ), 'dir' );

    const tsconfigPath = path.join( dir, 'tsconfig.json' );
    fs.writeFileSync( tsconfigPath, JSON.stringify({
        compilerOptions : {
            target                 : 'ES2022',
            module                 : 'ESNext',
            moduleResolution       : 'Bundler',
            strict                 : true,
            skipLibCheck           : true,
            experimentalDecorators : true,
            paths                  : {
                '@webergency-utils/server' : [ serverEntry ]
            }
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

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

describe( 'server bundler plugin (unplugin)', () =>
{
    it( 'filters files via shouldTransformServerFile', () =>
    {
        expect( shouldTransformServerFile( 'export const x = 1;', '/app/src/util.ts' )).toBe( false );
        expect( shouldTransformServerFile( '@Controller("/a") class A {}', '/app/node_modules/pkg/a.ts' )).toBe( false );
        expect( shouldTransformServerFile( '@Controller("/a") class A {}', '/app/src/a.js' )).toBe( false );
        expect( shouldTransformServerFile( '@Controller("/a") class A {}', '/app/src/a.ts' )).toBe( true );
        expect( shouldTransformServerFile( 'class G implements Guard {}', '/app/src/g.ts' )).toBe( true );
        expect( shouldTransformServerFile( "import { assert } from '@webergency-utils/typechecker';", '/app/src/t.ts' )).toBe( true );
        expect( shouldTransformServerFile( "import { assert } from '@webergency-utils/typechecker';", '/app/src/t.ts', { typechecker : false })).toBe( false );
        expect( shouldTransformServerFile( 'export const x = 1;', '/app/src/a.ts', { include : () => true, exclude : ( id ) => id.endsWith( 'a.ts' ) })).toBe( false );

        // Regression test for CodeQL js/polynomial-redos on whitespace-heavy `implements` strings
        const start = performance.now();
        expect( shouldTransformServerFile( 'implements ' + ' '.repeat( 100_000 ), '/app/src/a.ts' )).toBe( false );
        expect( performance.now() - start ).toBeLessThan( 100 );
    });

    it( 'transforms server AOT + typechecker assert<T>() in one pass, transpiles, watches deps, and disposes', () =>
    {
        const { dir, tsconfigPath } = makeTempProject({
            'src/dto.ts'  : 'export interface ItemDto { name: string }',
            'src/ctrl.ts' : [
                "import { Controller, Post, Body } from '@webergency-utils/server';",
                "import { assert } from '@webergency-utils/typechecker';",
                "import type { ItemDto } from './dto.js';",
                "@Controller( '/items' )",
                'export class ItemController',
                '{',
                "    @Post( '/' )",
                '    create( @Body() body: ItemDto )',
                '    {',
                '        return assert<ItemDto>( body );',
                '    }',
                '}'
            ].join( '\n' )
        });

        const ctrlPath = path.join( dir, 'src/ctrl.ts' );
        const code = fs.readFileSync( ctrlPath, 'utf8' );
        const controller = createServerBundlerTransformer({ cwd : dir, tsconfig : tsconfigPath });

        try
        {
            const out = controller.transform( code, ctrlPath );
            expect( out ).not.toBeNull();
            expect( out!.code ).toContain( 'Symbol.for("webergency.server.controller")' );
            expect( out!.code ).toContain( '/items' );
            expect( out!.code ).not.toContain( 'assert<ItemDto>' );
            expect( out!.map?.mappings ).toBeDefined();

            const watchFiles = controller.getWatchFiles( ctrlPath ).map( f => f.replace( /\\/g, '/' ));
            expect( watchFiles.some( f => f.endsWith( '/src/ctrl.ts' ))).toBe( true );
            expect( watchFiles.some( f => f.endsWith( '/src/dto.ts' ))).toBe( true );

            // All watch files branch
            expect( controller.getWatchFiles().length ).toBeGreaterThan( 0 );

            // Invalidate specific and global
            controller.invalidate( ctrlPath );
            controller.invalidate();

            // Re-run with unchanged non-server file returns null
            const utilPath = path.join( dir, 'src/util.ts' );
            expect( controller.transform( 'export const x = 1;', utilPath )).toBeNull();
        }
        finally
        {
            controller.dispose?.();
        }

        // transpile: true emits valid JS without TS types
        const transpiledCtrl = createServerBundlerTransformer({ cwd : dir, tsconfig : tsconfigPath, transpile : true });

        try
        {
            const out = transpiledCtrl.transform( code, ctrlPath );
            expect( out ).not.toBeNull();
            expect( out!.code ).toContain( 'Symbol.for' );
            expect( out!.code ).not.toContain( 'body: ItemDto' );
            expect( out!.map?.mappings ).toBeDefined();
        }
        finally
        {
            transpiledCtrl.dispose?.();
        }
    });

    it( 'throws ServerDiagnosticError when diagnostics: true hits TS90001 or invalid AOT decorator', () =>
    {
        const { dir, tsconfigPath } = makeTempProject({
            'src/bad-static.ts' : [
                "import { constraint } from '@webergency-utils/typechecker';",
                'export const age: number & constraint.Minimum<18> = 5;'
            ].join( '\n' ),
            'src/bad-aot.ts' : [
                "import { Controller, Get, Reviver } from '@webergency-utils/server';",
                "@Controller( '/r' )",
                'export class BadController',
                '{',
                '    @Reviver()',
                "    @Get( '/' )",
                '    index() { return {}; }',
                '}'
            ].join( '\n' )
        });

        const controller = createServerBundlerTransformer({ cwd : dir, tsconfig : tsconfigPath, diagnostics : true });

        try
        {
            const staticPath = path.join( dir, 'src/bad-static.ts' );
            expect(() => controller.transform( fs.readFileSync( staticPath, 'utf8' ), staticPath )).toThrow( ServerDiagnosticError );

            const aotPath = path.join( dir, 'src/bad-aot.ts' );
            expect(() => controller.transform( fs.readFileSync( aotPath, 'utf8' ), aotPath )).toThrow( ServerDiagnosticError );
        }
        finally
        {
            controller.dispose?.();
        }
    });

    it( 'supports Vite, Rollup, Webpack, and webpack-loader lifecycle hooks including HMR and teardown', () =>
    {
        const { dir, tsconfigPath } = makeTempProject({
            'src/dto.ts'  : 'export interface User { id: number }',
            'src/ctrl.ts' : [
                "import { Controller, Get } from '@webergency-utils/server';",
                "import type { User } from './dto.js';",
                "@Controller( '/users' )",
                'export class UserController',
                '{',
                "    @Get( '/' )",
                '    list(): User[] { return []; }',
                '}'
            ].join( '\n' ),
            'src/bad.ts' : [
                "import { constraint } from '@webergency-utils/typechecker';",
                'export const n: number & constraint.Minimum<10> = 1;'
            ].join( '\n' )
        });

        const ctrlPath = path.join( dir, 'src/ctrl.ts' );
        const ctrlCode = fs.readFileSync( ctrlPath, 'utf8' );
        const dtoPath = path.join( dir, 'src/dto.ts' );
        const badPath = path.join( dir, 'src/bad.ts' );
        const badCode = fs.readFileSync( badPath, 'utf8' );

        // Vite plugin (build mode + closeBundle dispose)
        const viteBuild = serverVite({ cwd : dir, tsconfig : tsconfigPath, diagnostics : true });
        const watched: string[] = [];
        const errors: string[] = [];
        const viteCtx = {
            addWatchFile : ( f: string ) => { watched.push( f ) },
            error        : ( m: string ) => { errors.push( m ) }
        };
        const viteRes = viteBuild.transform.call( viteCtx, ctrlCode, ctrlPath );
        expect( viteRes?.code ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( watched.length ).toBeGreaterThan( 0 );
        expect( viteBuild.transform.call( viteCtx, badCode, badPath )).toBeNull();
        expect( errors[0]).toContain( 'TS90001' );

        const invalidatedMods: any[] = [];
        const fakeMod = { id : ctrlPath };
        const hmrMods = viteBuild.handleHotUpdate({
            file    : dtoPath,
            modules : [],
            server  : {
                moduleGraph : {
                    getModulesByFile : () => [ fakeMod ],
                    invalidateModule : ( m: any ) => { invalidatedMods.push( m ) }
                }
            }
        });
        expect( hmrMods ).toContain( fakeMod );
        expect( invalidatedMods ).toContain( fakeMod );
        viteBuild.closeBundle();

        // Vite plugin (serve mode closes via httpServer 'close')
        const viteServe = serverPlugin({ cwd : dir, tsconfig : tsconfigPath });
        let closeCb: (() => void ) | undefined;
        viteServe.configureServer({
            httpServer : {
                once : ( ev: string, cb: () => void ) => { if( ev === 'close' ){ closeCb = cb } }
            }
        });
        viteServe.closeBundle();
        closeCb?.();

        // Rollup plugin
        const rollupPlugin = serverRollup({ cwd : dir, tsconfig : tsconfigPath });
        const rollupRes = rollupPlugin.transform.call( viteCtx, ctrlCode, ctrlPath );
        expect( rollupRes?.code ).toContain( 'Symbol.for("webergency.server.controller")' );
        rollupPlugin.watchChange( ctrlPath );
        rollupPlugin.closeBundle();

        // Webpack plugin + loader (sync & async & sourcemap composition & shutdown cleanup)
        const wpPlugin = serverWebpack({ cwd : dir, tsconfig : tsconfigPath });
        let watchRunCb: (( c: any ) => void ) | undefined;
        let shutdownCb: (() => void ) | undefined;
        const compiler: any = {
            options : {},
            hooks   : {
                watchRun : { tap : ( _n: string, cb: ( c: any ) => void ) => { watchRunCb = cb } },
                shutdown : { tap : ( _n: string, cb: () => void ) => { shutdownCb = cb } }
            }
        };
        wpPlugin.apply( compiler );
        const rule = compiler.options.module.rules[0];
        const controllerKey: string = rule.use[0].options.controllerKey;
        expect( getServerWebpackController( controllerKey )).toBeDefined();

        const deps: string[] = [];
        const syncOut = serverWebpackLoader.call(
            {
                resourcePath  : ctrlPath,
                getOptions    : () => ({ controllerKey }),
                addDependency : ( d: string ) => { deps.push( d ) }
            },
            ctrlCode
        );
        expect( String( syncOut )).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( deps.length ).toBeGreaterThan( 0 );

        // Missing controller passthrough
        expect( serverWebpackLoader.call({ resourcePath : ctrlPath, getOptions : () => ({}) }, ctrlCode )).toBe( ctrlCode );

        // Async loader with input sourcemap composition
        let asyncRes: { err : any, code : string, map : any } | undefined;
        serverWebpackLoader.call(
            {
                resourcePath  : ctrlPath,
                getOptions    : () => ({ controllerKey }),
                addDependency : () => {},
                async         : () => ( err: any, code: string, map: any ) => { asyncRes = { err, code, map } }
            },
            ctrlCode,
            { version : 3, sources : [ 'orig.ts' ], names : [], mappings : 'AAAA' }
        );
        expect( asyncRes?.err ).toBeNull();
        expect( asyncRes?.code ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( asyncRes?.map?.mappings ).toBeDefined();

        // Direct transform + watchRun + shutdown
        expect( wpPlugin.transform( ctrlCode, ctrlPath )?.code ).toContain( 'Symbol.for' );
        watchRunCb?.({ modifiedFiles : [ ctrlPath ], removedFiles : [ dtoPath ] });
        watchRunCb?.({});
        shutdownCb?.();
        expect( getServerWebpackController( controllerKey )).toBeUndefined();
        expect( unregisterServerWebpackController( controllerKey )).toBe( false );
    });

    it( 'bundles a @Controller + assert<T>() end-to-end with esbuild and emits tree-shaken AOT metadata', async () =>
    {
        const { dir, tsconfigPath } = makeTempProject({
            'src/entry.ts' : [
                "import { Controller, Post, Body } from '@webergency-utils/server';",
                "import { assert } from '@webergency-utils/typechecker';",
                'interface Payload { name: string; count: number }',
                "@Controller( '/api' )",
                'export class ApiController',
                '{',
                "    @Post( '/echo' )",
                '    echo( @Body() payload: Payload )',
                '    {',
                '        return assert<Payload>( payload );',
                '    }',
                '}'
            ].join( '\n' )
        });

        const entryPath = path.join( dir, 'src/entry.ts' );
        const outfile = path.join( dir, 'bundle.mjs' );

        const result = await esbuild.build({
            entryPoints : [ entryPath ],
            bundle      : true,
            format      : 'esm',
            platform    : 'node',
            outfile,
            tsconfig    : tsconfigPath,
            external    : [ '@webergency-utils/server' ],
            plugins     : [ serverEsbuild({ cwd : dir, tsconfig : tsconfigPath }) ]
        });

        expect( result.errors ).toHaveLength( 0 );
        const bundled = fs.readFileSync( outfile, 'utf8' );
        expect( bundled ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( bundled ).toContain( '/api/echo' );
        // Unused typechecker runtime helpers (e.g. random generators) should be tree-shaken away
        expect( bundled ).not.toContain( 'generateRandomUuid' );

        const mod = await import( pathToFileURL( outfile ).href );
        const meta = mod.ApiController[Symbol.for( 'webergency.server.controller' )];
        expect( meta.endpoints ).toHaveLength( 1 );
        expect( meta.endpoints[0].path ).toBe( '/api/echo' );

        const ctrl = new mod.ApiController();
        expect( ctrl.echo({ name : 'ok', count : 1 })).toEqual({ name : 'ok', count : 1 });
        expect(() => ctrl.echo({ name : 'ok', count : 'nope' })).toThrow();
    });
});
