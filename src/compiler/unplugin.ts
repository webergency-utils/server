import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    DiagnosticCategory,
    ModuleKind,
    ModuleResolutionKind,
    NewLineKind,
    ScriptTarget,
    createCompatSession,
    getDefaultSession,
    getLineAndCharacterOfPosition,
    getLineStarts,
    type CompatProgram
} from '@webergency-utils/typechecker/ts-compat';
import typecheckerTransformer, { collectStaticConstraintDiagnostics } from '@webergency-utils/typechecker/transformer';
import {
    buildDirectSourceMap,
    composeSourceMaps as tcComposeSourceMaps,
    composeTranspiledSourceMap,
    formatStaticDiagnostic,
    shouldTransformFile
} from '@webergency-utils/typechecker/unplugin';
import { flattenDiagnosticMessage } from './compat.js';
import compilerPlugin from './plugin.js';

export interface SourceMapV3
{
    version        : 3
    file           : string
    sources        : string[]
    sourcesContent : string[]
    names          : string[]
    mappings       : string
}

export interface TransformOutput
{
    code : string
    map? : any
}

export const composeSourceMaps: ( outerMap: SourceMapV3, innerMap: SourceMapV3 ) => SourceMapV3 = tcComposeSourceMaps;

export interface ServerBundlerOptions
{
    /** Path to `tsconfig.json` (defaults to `tsconfig.json` in `cwd`). */
    tsconfig?         : string
    /** Working directory used to locate `tsconfig.json` (defaults to `process.cwd()`). */
    cwd?              : string
    /** File filter regex or predicate (defaults to `/\.(?:ts|tsx|mts|cts)$/`). */
    include?          : RegExp | (( id: string ) => boolean )
    /** File exclusion regex or predicate (defaults to `/node_modules/`). */
    exclude?          : RegExp | (( id: string ) => boolean )
    /** Run `@webergency-utils/typechecker/transformer` before server AOT in the same program pass (default `true`). */
    typechecker?      : boolean
    /** When `true`, also transpile TypeScript syntax to JavaScript after AOT expansion (default `false`). */
    transpile?        : boolean
    /** When `true`, emit static `90001`/`90002`/`90003` diagnostics during bundler transforms (default `false`). */
    diagnostics?      : boolean
    /** Additional module specifiers that should trigger typechecker transformation. */
    importSpecifiers? : string[]
}

export interface ServerBundlerController
{
    transform     : ( code: string, id: string ) => TransformOutput | null
    invalidate    : ( id?: string ) => void
    getWatchFiles : ( filePath?: string ) => string[]
    dispose?      : () => void
}

function formatServerDiagnostic( d: any ): string
{
    if( d?.file && typeof d.start === 'number' )
    {
        return formatStaticDiagnostic( d );
    }

    const message = flattenDiagnosticMessage( d?.messageText ?? d?.text ?? d, '\n' );

    return `error TS${d?.code ?? 90001}: ${message}`;
}

export class ServerDiagnosticError extends Error
{
    public readonly diagnostics : any[];

    constructor( diagnostics: any[])
    {
        super( diagnostics.map( formatServerDiagnostic ).join( '\n' ));
        this.name = 'ServerDiagnosticError';
        this.diagnostics = diagnostics;
    }
}

function toEsbuildError( d: any )
{
    const text = `[TS${d?.code ?? 90001}] ${getDefaultSession().flattenDiagnosticMessageText( d?.messageText ?? d?.text ?? '', '\n' )}`;

    if( d?.file && typeof d.start === 'number' )
    {
        const pos = getLineAndCharacterOfPosition( d.file, d.start );
        const lineStarts = getLineStarts( d.file );
        const lineStart = lineStarts[pos.line] ?? 0;
        const nextLineStart = pos.line + 1 < lineStarts.length ? lineStarts[pos.line + 1] : d.file.text.length;
        const lineText = d.file.text.slice( lineStart, nextLineStart ).replace( /\r?\n$/, '' );

        return {
            text,
            location : {
                file   : d.file.fileName,
                line   : pos.line + 1,
                column : pos.character,
                length : d.length ?? 0,
                lineText
            }
        };
    }

    return { text };
}

const DEFAULT_INCLUDE_RE = /\.(?:ts|tsx|mts|cts)$/;
const DEFAULT_EXCLUDE_RE = /(?:^|[/\\])node_modules(?:[/\\]|$)/;
const SERVER_DECORATOR_RE = /@(?:Controller|Injectable|Module|Get|Post|Put|Delete|Patch|Head|Options|All|Ws|Sse|MessagePattern|EventPattern|Guard|UseGuards|UseInterceptors|Param|Params|Query|Body|Headers|Header|Cookie|Cookies|File|Files)\b/;
const SERVER_IMPLEMENTS_RE = /\bimplements\b/;
const SERVER_INTERFACE_RE = /\b(?:Guard|Interceptor|Middleware)\b/;

const SERVER_WEBPACK_REGISTRY_SYMBOL = Symbol.for( '@webergency-utils/server/webpackControllers' );

function getServerWebpackRegistry(): Map<string, ServerBundlerController>
{
    const g = globalThis as Record<PropertyKey, any>;

    if( !g[SERVER_WEBPACK_REGISTRY_SYMBOL])
    {
        g[SERVER_WEBPACK_REGISTRY_SYMBOL] = new Map<string, ServerBundlerController>();
    }

    return g[SERVER_WEBPACK_REGISTRY_SYMBOL] as Map<string, ServerBundlerController>;
}

let serverWebpackControllerSeq = 0;

/** Register a server bundler controller under a JSON-serializable key (compatible with Webpack 5 persistent cache & Rspack). */
export function registerServerWebpackController( controller: ServerBundlerController ): string
{
    const key = `wb_wp_${++serverWebpackControllerSeq}_${Math.random().toString( 36 ).slice( 2, 10 )}`;
    getServerWebpackRegistry().set( key, controller );

    return key;
}

/** Look up a previously registered server Webpack controller by its serializable registry key. */
export function getServerWebpackController( key: string ): ServerBundlerController | undefined
{
    return getServerWebpackRegistry().get( key );
}

/** Remove a previously registered server Webpack controller from the global registry. */
export function unregisterServerWebpackController( key: string ): boolean
{
    return getServerWebpackRegistry().delete( key );
}

function matchesFilter( filter: RegExp | (( id: string ) => boolean ), id: string ): boolean
{
    return typeof filter === 'function' ? filter( id ) : filter.test( id );
}

/** Fast pre-filter determining whether a file may need server AOT or typechecker transformation. */
export function shouldTransformServerFile(
    code    : string,
    id      : string,
    options : ServerBundlerOptions = {}
): boolean
{
    const cleanId = id.split( '?' )[0].replace( /\\/g, '/' );
    const include = options.include ?? DEFAULT_INCLUDE_RE;
    const exclude = options.exclude ?? DEFAULT_EXCLUDE_RE;

    if( !matchesFilter( include, cleanId ) || matchesFilter( exclude, cleanId ))
    {
        return false;
    }

    if( SERVER_DECORATOR_RE.test( code ) || ( SERVER_IMPLEMENTS_RE.test( code ) && SERVER_INTERFACE_RE.test( code )))
    {
        return true;
    }

    if( options.typechecker !== false )
    {
        return shouldTransformFile( code, id, {
            include,
            exclude,
            importSpecifiers : options.importSpecifiers
        });
    }

    return false;
}

function loadTsConfig(
    session : ReturnType<typeof createCompatSession>,
    options : ServerBundlerOptions
): { options : Record<string, any>, fileNames : string[] }
{
    const cwd = options.cwd ?? process.cwd();
    const configPath = options.tsconfig
        ? path.resolve( cwd, options.tsconfig )
        : session.findConfigFile( cwd, ( f ) => fs.existsSync( f ), 'tsconfig.json' );

    if( configPath && fs.existsSync( configPath ))
    {
        const configFile = session.readConfigFile( configPath );

        if( !configFile.error )
        {
            const parsed = session.parseJsonConfigFileContent(
                configFile.config,
                path.dirname( configPath ),
                undefined,
                configPath
            );

            return {
                options   : parsed.options ?? {},
                fileNames : parsed.fileNames ?? []
            };
        }
    }

    return {
        options : {
            target           : ScriptTarget.ES2022,
            module           : ModuleKind.ESNext,
            moduleResolution : ModuleResolutionKind.Bundler,
            strict           : true
        },
        fileNames : []
    };
}

/** Creates a framework-agnostic AOT transformer controller backed by a shared `CompatProgram`. */
export function createServerBundlerTransformer(
    options: ServerBundlerOptions = {}
): ServerBundlerController
{
    const session = createCompatSession({ cwd : options.cwd ?? process.cwd() });
    const parsedConfig = loadTsConfig( session, options );
    const compilerOptions: Record<string, any> =
    {
        ...parsedConfig.options,
        experimentalDecorators : parsedConfig.options.experimentalDecorators ?? true,
        noEmit                 : false
    };
    const rootFiles = new Set<string>(
        ( parsedConfig.fileNames ?? []).map( f => path.resolve( f ).replace( /\\/g, '/' ))
    );
    const overlays = new Map<string, string>();
    let cachedProgram: CompatProgram | undefined;
    let lastProgram: CompatProgram | undefined;
    const moduleResolver = session.createModuleResolver( compilerOptions );
    const watchCacheByProgram = new WeakMap<CompatProgram, Map<string, string[]>>();

    const dispose = (): void =>
    {
        cachedProgram = undefined;

        if( lastProgram )
        {
            lastProgram.dispose();
            lastProgram = undefined;
        }

        moduleResolver.dispose();
        session.dispose();
    };

    const invalidate = ( id?: string ): void =>
    {
        if( id )
        {
            const norm = path.resolve( id.split( '?' )[0]).replace( /\\/g, '/' );
            overlays.delete( norm );
        }
        else
        {
            overlays.clear();
        }

        cachedProgram = undefined;
    };

    const collectAllProgramWatchFiles = ( prog: CompatProgram ): string[] =>
    {
        const watched: string[] = [];

        for( const name of prog.getSourceFileNames())
        {
            if( name.includes( 'node_modules' )){ continue }

            watched.push( name );
        }

        return watched;
    };

    const getWatchFiles = ( filePath?: string ): string[] =>
    {
        const prog = cachedProgram ?? lastProgram;

        if( !prog ){ return [] }

        if( !filePath ){ return collectAllProgramWatchFiles( prog ) }

        const normFile = path.resolve( filePath.split( '?' )[0]).replace( /\\/g, '/' );
        let progCache = watchCacheByProgram.get( prog );

        if( !progCache )
        {
            progCache = new Map<string, string[]>();
            watchCacheByProgram.set( prog, progCache );
        }

        const cached = progCache.get( normFile );

        if( cached ){ return cached }

        const rootSf = prog.getSourceFile( normFile );

        if( !rootSf ){ return collectAllProgramWatchFiles( prog ) }

        const visited = new Set<string>();
        const queue: any[] = [ rootSf ];
        visited.add( path.resolve( rootSf.fileName ).replace( /\\/g, '/' ));

        while( queue.length > 0 )
        {
            const current = queue.shift()!;
            const pre = session.preProcessFile( current );

            for( const imp of pre.importedFiles )
            {
                const resolved = moduleResolver.resolveModuleName( imp.fileName, current.fileName )?.resolvedModule;

                if( !resolved?.resolvedFileName ){ continue }

                const depNorm = path.resolve( resolved.resolvedFileName ).replace( /\\/g, '/' );

                if( depNorm.includes( 'node_modules' ) || visited.has( depNorm )){ continue }

                visited.add( depNorm );
                const depSf = prog.getSourceFile( depNorm ) ?? prog.getSourceFile( resolved.resolvedFileName );

                if( depSf ){ queue.push( depSf ) }
            }
        }

        const result = [ ...visited ];
        progCache.set( normFile, result );

        return result;
    };

    const transform = ( code: string, id: string ): TransformOutput | null =>
    {
        if( !shouldTransformServerFile( code, id, options )){ return null }

        const cleanId = path.resolve( id.split( '?' )[0]).replace( /\\/g, '/' );
        const prev = overlays.get( cleanId );

        if( prev !== code )
        {
            overlays.set( cleanId, code );
            rootFiles.add( cleanId );
            cachedProgram = undefined;
        }

        if( !cachedProgram )
        {
            const prevProgram = lastProgram;
            cachedProgram = session.createProgram({
                rootNames  : [ ...rootFiles ],
                compilerOptions,
                files      : overlays,
                oldProgram : prevProgram?.isTs7 ? undefined : prevProgram?.program
            });
            lastProgram = cachedProgram;

            if( prevProgram && prevProgram.isTs7 )
            {
                prevProgram.dispose();
            }
        }

        const sourceFile = cachedProgram.getSourceFile( cleanId );

        if( !sourceFile ){ return null }

        if( options.diagnostics )
        {
            const diags = collectStaticConstraintDiagnostics( sourceFile, cachedProgram.checker );

            if( diags.length > 0 )
            {
                throw new ServerDiagnosticError( diags );
            }
        }

        const aotDiagnostics: any[] = [];
        const beforeTransforms: (( sf: any ) => any )[] = [];

        // Run server AOT first so class declarations retain their original TS 7.1 RemoteNode
        // handles for `checker.getTypeAtLocation(classDecl)`. Untouched method bodies (and
        // typechecker macros inside them) keep their RemoteNode handles for the second pass.
        beforeTransforms.push(
            compilerPlugin( cachedProgram, undefined, {
                addDiagnostic : ( d: any ) => { aotDiagnostics.push( d ) }
            })() as ( sf: any ) => any
        );

        if( options.typechecker !== false )
        {
            beforeTransforms.push( typecheckerTransformer( cachedProgram.program, { skipDiagnostics : true })() as ( sf: any ) => any );
        }

        const transformResult = session.transformNodes([ sourceFile ], ( node: any ) =>
        {
            let current = node;

            for( const fn of beforeTransforms )
            {
                current = fn( current );
            }

            return current;
        });
        const transformedSf = transformResult.transformed[0];
        transformResult.dispose();

        const aotErrors = aotDiagnostics.filter(( d: any ) => d.category === DiagnosticCategory.Error );

        if( aotErrors.length > 0 )
        {
            throw new ServerDiagnosticError( aotErrors );
        }

        if( transformedSf === sourceFile ){ return null }

        const printed = session.printFile( transformedSf, { newLine : NewLineKind.LineFeed });

        if( printed === code ){ return null }

        if( options.transpile )
        {
            const transpiled = session.transpileModule( printed, {
                compilerOptions : {
                    ...compilerOptions,
                    module    : ModuleKind.ESNext,
                    sourceMap : true
                },
                fileName : cleanId
            });
            const transpiledCode = transpiled.outputText.replace( /\r?\n?\/\/# sourceMappingURL=[^\r\n]*\s*$/, '' );

            return {
                code : transpiledCode,
                map  : transpiled.sourceMapText
                    ? composeTranspiledSourceMap( transpiled.sourceMapText, code, printed, cleanId )
                    : buildDirectSourceMap( code, transpiledCode, cleanId )
            };
        }

        return {
            code : printed,
            map  : buildDirectSourceMap( code, printed, cleanId )
        };
    };

    return { transform, invalidate, getWatchFiles, dispose };
}

function addPluginWatchFiles( pluginCtx: any, controller: ServerBundlerController, filePath?: string ): void
{
    if( typeof pluginCtx?.addWatchFile !== 'function' ){ return }

    for( const dep of controller.getWatchFiles( filePath ))
    {
        pluginCtx.addWatchFile( dep );
    }
}

function runPluginTransform(
    pluginCtx  : any,
    controller : ServerBundlerController,
    code       : string,
    id         : string
): TransformOutput | null
{
    try
    {
        return controller.transform( code, id );
    }
    catch( err )
    {
        if( err instanceof ServerDiagnosticError && typeof pluginCtx?.error === 'function' )
        {
            pluginCtx.error( err.message );

            return null;
        }

        throw err;
    }
}

function resolveWebpackLoaderPath(): string
{
    const currentDir = typeof __dirname === 'string'
        ? __dirname
        : path.dirname( fileURLToPath( import.meta.url ));
    const cjsCandidate = path.join( currentDir, 'webpack-loader.cjs' );

    if( fs.existsSync( cjsCandidate )){ return cjsCandidate }

    const jsCandidate = path.join( currentDir, 'webpack-loader.js' );

    if( fs.existsSync( jsCandidate )){ return jsCandidate }

    return path.join( currentDir, 'webpack-loader.ts' );
}

/** Vite / Vitest plugin for `@webergency-utils/server` AOT compilation. */
export function serverVite( options: ServerBundlerOptions = {})
{
    const controller = createServerBundlerTransformer( options );
    const transformedFiles = new Set<string>();
    let isServe = false;

    return {
        name    : 'webergency-server-aot',
        enforce : 'pre' as const,
        configureServer( server: { httpServer? : { once? : ( event: string, cb: () => void ) => void } | null })
        {
            isServe = true;
            server?.httpServer?.once?.( 'close', () =>
            {
                controller.dispose?.();
            });
        },
        closeBundle()
        {
            if( !isServe )
            {
                controller.dispose?.();
            }
        },
        transform( this: any, code: string, id: string )
        {
            const res = runPluginTransform( this, controller, code, id );

            if( res )
            {
                const cleanId = path.resolve( id.split( '?' )[0]).replace( /\\/g, '/' );
                transformedFiles.add( cleanId );
                addPluginWatchFiles( this, controller, cleanId );
            }

            return res;
        },
        handleHotUpdate( ctx: { file : string, server? : any, modules? : any[] })
        {
            const changedFile = path.resolve( ctx.file.split( '?' )[0]).replace( /\\/g, '/' );
            const affectedConsumers: string[] = [];

            for( const consumerId of transformedFiles )
            {
                if( consumerId === changedFile ){ continue }

                const deps = controller.getWatchFiles( consumerId );

                if( deps.length === 0 || deps.includes( changedFile ) || changedFile.endsWith( '.d.ts' ))
                {
                    affectedConsumers.push( consumerId );
                }
            }

            controller.invalidate( ctx.file );

            const moduleGraph = ctx.server?.moduleGraph;

            if( !moduleGraph || affectedConsumers.length === 0 ){ return }

            const affected = new Set<any>();

            for( const consumerId of affectedConsumers )
            {
                const byFile = typeof moduleGraph.getModulesByFile === 'function'
                    ? moduleGraph.getModulesByFile( consumerId )
                    : undefined;

                if( byFile )
                {
                    for( const mod of byFile )
                    {
                        moduleGraph.invalidateModule?.( mod );
                        affected.add( mod );
                    }
                }
            }

            if( affected.size > 0 )
            {
                const combined = new Set<any>( ctx.modules || []);

                for( const mod of affected ){ combined.add( mod ) }

                return [ ...combined ];
            }
        }
    };
}

/** Rollup plugin for `@webergency-utils/server` AOT compilation. */
export function serverRollup( options: ServerBundlerOptions = {})
{
    const controller = createServerBundlerTransformer( options );

    return {
        name : 'webergency-server-aot',
        transform( this: any, code: string, id: string )
        {
            const res = runPluginTransform( this, controller, code, id );

            if( res ){ addPluginWatchFiles( this, controller, id ) }

            return res;
        },
        watchChange( id: string )
        {
            controller.invalidate( id );
        },
        closeBundle()
        {
            controller.dispose?.();
        }
    };
}

/** esbuild plugin for `@webergency-utils/server` AOT compilation. */
export function serverEsbuild( options: ServerBundlerOptions = {})
{
    const controller = createServerBundlerTransformer( options );
    const filter = options.include instanceof RegExp ? options.include : DEFAULT_INCLUDE_RE;
    const include = options.include ?? DEFAULT_INCLUDE_RE;
    const exclude = options.exclude ?? DEFAULT_EXCLUDE_RE;

    return {
        name : 'webergency-server-aot',
        setup( build: {
            onStart?   : ( cb: () => void ) => void
            onDispose? : ( cb: () => void ) => void
            onLoad     : ( opts: { filter : RegExp, namespace? : string }, cb: ( args: { path : string }) => any ) => void
        })
        {
            if( typeof build.onStart === 'function' )
            {
                build.onStart(() =>
                {
                    controller.invalidate();
                });
            }

            if( typeof build.onDispose === 'function' )
            {
                build.onDispose(() =>
                {
                    controller.dispose?.();
                });
            }

            build.onLoad({ filter, namespace : 'file' }, ( args: { path : string }) =>
            {
                const cleanId = args.path.split( '?' )[0].replace( /\\/g, '/' );

                if( !matchesFilter( include, cleanId ) || matchesFilter( exclude, cleanId ))
                {
                    return null;
                }

                const raw = fs.readFileSync( args.path, 'utf8' );
                let res: TransformOutput | null;

                try
                {
                    res = controller.transform( raw, args.path );
                }
                catch( err )
                {
                    if( err instanceof ServerDiagnosticError )
                    {
                        return { errors : err.diagnostics.map( toEsbuildError ) };
                    }

                    throw err;
                }

                if( !res ){ return null }

                const ext = path.extname( args.path ).toLowerCase();
                const loader = ext === '.tsx' ? 'tsx' : ( options.transpile ? 'js' : 'ts' );
                let contents = res.code;

                if( res.map )
                {
                    const mapJson = typeof res.map === 'string' ? res.map : JSON.stringify( res.map );
                    const encoded = Buffer.from( mapJson, 'utf8' ).toString( 'base64' );
                    contents = `${contents}\n//# sourceMappingURL=data:application/json;base64,${encoded}\n`;
                }

                return {
                    contents,
                    loader,
                    watchFiles : controller.getWatchFiles( args.path )
                };
            });
        }
    };
}

/** Webpack / Rspack plugin for `@webergency-utils/server` AOT compilation. */
export function serverWebpack( options: ServerBundlerOptions = {})
{
    const controller = createServerBundlerTransformer( options );
    const controllerKey = registerServerWebpackController( controller );
    const include = options.include ?? DEFAULT_INCLUDE_RE;
    const exclude = options.exclude ?? DEFAULT_EXCLUDE_RE;

    return {
        name : 'webergency-server-aot',
        apply( compiler: any )
        {
            compiler.options = compiler.options || {};
            compiler.options.module = compiler.options.module || {};
            compiler.options.module.rules = compiler.options.module.rules || [];
            compiler.options.module.rules.unshift({
                test    : include,
                exclude,
                enforce : 'pre',
                use     : [
                    {
                        loader  : resolveWebpackLoaderPath(),
                        options : { controllerKey }
                    }
                ]
            });

            compiler.hooks?.watchRun?.tap( 'webergency-server-aot', ( comp: any ) =>
            {
                const modified: Iterable<string> | undefined = comp?.modifiedFiles;
                const removed: Iterable<string> | undefined = comp?.removedFiles;
                let invalidatedSpecific = false;

                if( modified )
                {
                    for( const f of modified )
                    {
                        controller.invalidate( f );
                        invalidatedSpecific = true;
                    }
                }

                if( removed )
                {
                    for( const f of removed )
                    {
                        controller.invalidate( f );
                        invalidatedSpecific = true;
                    }
                }

                if( !invalidatedSpecific )
                {
                    controller.invalidate();
                }
            });

            compiler.hooks?.shutdown?.tap( 'webergency-server-aot', () =>
            {
                controller.dispose?.();
                unregisterServerWebpackController( controllerKey );
            });
        },
        transform( code: string, id: string )
        {
            return controller.transform( code, id );
        }
    };
}

export const serverPlugin = Object.assign(
    ( options: ServerBundlerOptions = {}) => serverVite( options ),
    {
        vite    : serverVite,
        rollup  : serverRollup,
        esbuild : serverEsbuild,
        webpack : serverWebpack,
        raw     : createServerBundlerTransformer
    }
);

export default serverPlugin;
