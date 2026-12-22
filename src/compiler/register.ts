/**
 * Optional load-time AOT host for development without a prior dist emit.
 *
 * Usage:
 *   node --import @webergency-utils/server/register ./app.ts
 *
 * Applies the Webergency AOT transformer, then strips types via TypeScript
 * transpileModule so Node can execute the result as ESM.
 */
import fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import {
    CompatProgram,
    CompatSession,
    ModuleKind,
    ModuleResolutionKind,
    NewLineKind,
    ScriptKind,
    ScriptTarget,
    createCompatSession,
    isTs7,
    ts as ts56
} from '@webergency-utils/typechecker/ts-compat';
import { createBeforeTransformers, readTsPatchPlugins, TsPatchPlugin } from './emit-transformers.js';

interface CachedProgram
{
    compatProgram : CompatProgram
    program       : any
    plugins       : TsPatchPlugin[]
    configDir     : string
    sourceMtimes  : Map<string, number>
    loadedFiles   : Set<string>
    configMtime   : number
}

const programCache = new Map<string, CachedProgram>();
const HOOKS_REGISTERED = Symbol.for( 'webergency.server.register.hooks' );

let registerSession: CompatSession | undefined;
let registerExitHook = false;

function getRegisterSession(): CompatSession
{
    if( !registerSession )
    {
        registerSession = createCompatSession({ cwd : process.cwd() });

        if( !registerExitHook )
        {
            registerExitHook = true;
            process.once( 'exit', () =>
            {
                for( const entry of programCache.values())
                {
                    try
                    {
                        entry.compatProgram.dispose();
                    }
                    catch{}
                }

                programCache.clear();
                registerSession?.dispose();
                registerSession = undefined;
            });
        }
    }

    return registerSession;
}

function isFile( file: string ): boolean
{
    try
    {
        return fs.statSync( file, { throwIfNoEntry : false })?.isFile() === true;
    }
    catch
    {
        return false;
    }
}

function mtimeOf( file: string ): number
{
    try
    {
        return fs.statSync( file, { throwIfNoEntry : false })?.mtimeMs ?? 0;
    }
    catch
    {
        return 0;
    }
}

/**
 * A `Program` snapshots file contents at creation, so a long-lived process would keep
 * type-checking against the source as it was on first load. Rebuild whenever a requested
 * file or its tsconfig has a different mtime than when the cached program was built.
 *
 * First-time loads of distinct files during startup only stat `configPath` and `fileName`
 * (O(1) per file, O(N) total startup). Full tracked-file invalidation runs when a file is
 * re-requested (hot-reload or repeated `getProgramFor` calls).
 */
function isStale( cached: CachedProgram, fileName: string, configPath?: string ): boolean
{
    if( configPath !== undefined && mtimeOf( configPath ) !== cached.configMtime )
    {
        return true;
    }

    const currentMtime = mtimeOf( fileName );
    const recordedMtime = cached.sourceMtimes.get( fileName );

    if( recordedMtime !== undefined )
    {
        if( currentMtime !== recordedMtime )
        {
            return true;
        }
    }
    else if( !cached.compatProgram.getSourceFile( fileName ))
    {
        return true;
    }
    else
    {
        cached.sourceMtimes.set( fileName, currentMtime );
    }

    if( !cached.loadedFiles.has( fileName ))
    {
        cached.loadedFiles.add( fileName );

        return false;
    }

    for( const [ trackedFile, recorded ] of cached.sourceMtimes )
    {
        if( trackedFile === fileName ){ continue }

        if( mtimeOf( trackedFile ) !== recorded )
        {
            return true;
        }
    }

    return false;
}

function compileContextFor( fileName: string ): CachedProgram
{
    const session = getRegisterSession();
    const configPath = session.findConfigFile( path.dirname( fileName ), isFile, 'tsconfig.json' );
    const cacheKey = configPath || path.dirname( fileName );
    const cached = programCache.get( cacheKey );

    if( cached )
    {
        if( !isStale( cached, fileName, configPath ))
        {
            return cached;
        }

        programCache.delete( cacheKey );
        cached.compatProgram.dispose();
    }

    let options: Record<string, any> =
    {
        experimentalDecorators : true,
        target                 : ScriptTarget.ES2022,
        module                 : ModuleKind.ESNext,
        moduleResolution       : ModuleResolutionKind.Bundler,
        skipLibCheck           : true
    };
    let rootNames = [fileName];
    let plugins: TsPatchPlugin[] = [];
    const configDir = configPath ? path.dirname( configPath ) : path.dirname( fileName );

    if( configPath )
    {
        const configFile = session.readConfigFile( configPath );
        const parsed = session.parseJsonConfigFileContent(
            configFile.config,
            configDir,
            undefined,
            configPath
        );
        options = { ...parsed.options, experimentalDecorators : true };
        rootNames = parsed.fileNames.length
            ? ( parsed.fileNames.includes( fileName ) ? parsed.fileNames : [ ...parsed.fileNames, fileName ])
            : [fileName];
        const fromParsed = readTsPatchPlugins( parsed.options );
        plugins = fromParsed.length > 0 ? fromParsed : readTsPatchPlugins( configFile.config?.compilerOptions );
    }

    const compatProgram = session.createProgram({ rootNames, compilerOptions : options });
    const sourceMtimes = new Map<string, number>();
    sourceMtimes.set( fileName, mtimeOf( fileName ));

    for( const sf of compatProgram.getSourceFiles())
    {
        if( !sf.isDeclarationFile && !sf.fileName.includes( 'node_modules' ))
        {
            sourceMtimes.set( sf.fileName, mtimeOf( sf.fileName ));
        }
    }

    const entry: CachedProgram =
    {
        compatProgram,
        program     : compatProgram.program,
        plugins,
        configDir,
        sourceMtimes,
        loadedFiles : new Set([ fileName ]),
        configMtime : configPath ? mtimeOf( configPath ) : 0
    };
    programCache.set( cacheKey, entry );

    return entry;
}

export function getProgramFor( fileName: string ): any
{
    return compileContextFor( fileName ).program;
}

export function transformSource( fileName: string, sourceText: string ): string
{
    if( !/\.[cm]?tsx?$/.test( fileName ))
    {
        return sourceText;
    }

    const session = getRegisterSession();
    const { compatProgram, plugins, configDir } = compileContextFor( fileName );
    const boundSourceFile = compatProgram.getSourceFile( fileName );
    const useBound = Boolean( boundSourceFile && boundSourceFile.text === sourceText );
    const tempHandle = useBound
        ? undefined
        : session.createSourceFile(
            fileName,
            sourceText,
            ScriptTarget.ES2022,
            fileName.endsWith( 'x' ) ? ScriptKind.TSX : ScriptKind.TS
        );

    try
    {
        const sourceFile = useBound ? boundSourceFile : tempHandle!.sourceFile;
        const factories = createBeforeTransformers( compatProgram, undefined, plugins, configDir );
        let transformedText: string;

        if( isTs7 )
        {
            let current = sourceFile;

            for( const factoryFn of factories )
            {
                current = factoryFn( undefined )( current );
            }

            transformedText = session.printFile( current, { newLine : NewLineKind.LineFeed });
        }
        else
        {
            const result = ts56!.transform( sourceFile, factories );

            try
            {
                const transformed = result.transformed[0];
                transformedText = session.printFile( transformed, { newLine : NewLineKind.LineFeed });
            }
            finally
            {
                result.dispose();
            }
        }

        const transpiled = session.transpileModule( transformedText, {
            compilerOptions :
            {
                experimentalDecorators : true,
                target                 : ScriptTarget.ES2022,
                module                 : ModuleKind.ESNext,
                sourceMap              : false
            },
            fileName
        });

        return transpiled.outputText;
    }
    finally
    {
        tempHandle?.dispose();
    }
}

function fileURLToPathCompat( url: string ): string
{
    const u = new URL( url );

    return decodeURIComponent( u.pathname.startsWith( '/' ) && /^\/[A-Za-z]:/.test( u.pathname )
        ? u.pathname.slice( 1 )
        : u.pathname );
}

function resolveCandidateUrl( specifier: string, parentURL?: string ): string | null
{
    // Allow extensionless, .js -> .ts ESM specifiers, and .ts imports relative to parent
    if( !specifier.startsWith( '.' ) && !specifier.startsWith( '/' ))
    {
        return null;
    }

    const suffixIdx = specifier.search( /[?#]/ );
    const cleanSpecifier = suffixIdx === -1 ? specifier : specifier.slice( 0, suffixIdx );
    const suffix = suffixIdx === -1 ? '' : specifier.slice( suffixIdx );
    const parent = parentURL ? fileURLToPathCompat( parentURL ) : process.cwd();
    const base = path.resolve( path.dirname( parent ), cleanSpecifier );
    const candidates: string[] = [ base ];

    if( cleanSpecifier.endsWith( '.js' ))
    {
        const stem = base.slice( 0, -3 );
        candidates.push( stem + '.ts', stem + '.tsx' );
    }
    else if( cleanSpecifier.endsWith( '.mjs' ))
    {
        candidates.push( base.slice( 0, -4 ) + '.mts' );
    }
    else if( cleanSpecifier.endsWith( '.cjs' ))
    {
        candidates.push( base.slice( 0, -4 ) + '.cts' );
    }
    else
    {
        candidates.push(
            base + '.ts',
            base + '.tsx',
            base + '.mts',
            base + '.cts',
            path.join( base, 'index.ts' )
        );
    }

    for( const candidate of candidates )
    {
        if( isFile( candidate ))
        {
            return pathToFileURL( candidate ).href + suffix;
        }
    }

    return null;
}

function loadSync( url: string, context: any, nextLoad: any )
{
    const cleanUrl = url.split( /[?#]/ )[0];

    if( url.startsWith( 'file:' ) && /\.[cm]?tsx?$/.test( cleanUrl ))
    {
        const filePath = fileURLToPathCompat( url );

        if( !isFile( filePath ))
        {
            return nextLoad( url, context );
        }

        const sourceText = fs.readFileSync( filePath, 'utf8' );
        const transformed = transformSource( filePath, sourceText );

        return {
            format       : 'module',
            shortCircuit : true,
            source       : transformed
        };
    }

    return nextLoad( url, context );
}

function resolveSync( specifier: string, context: any, nextResolve: any )
{
    const url = resolveCandidateUrl( specifier, context?.parentURL );

    if( url !== null )
    {
        return {
            shortCircuit : true,
            url
        };
    }

    return nextResolve( specifier, context );
}

export async function load( url: string, context: any, nextLoad: any )
{
    return loadSync( url, context, nextLoad );
}

export async function resolve( specifier: string, context: any, nextResolve: any )
{
    return resolveSync( specifier, context, nextResolve );
}

/**
 * Install the AOT loader hooks in the current Node.js runtime.
 * Prefers synchronous `module.registerHooks` when available (Node 22.15+/23.5+/24+),
 * falling back to `module.register(import.meta.url)` on older Node 22 releases.
 * Guarded against double-registration and loader-thread recursion.
 */
export function installRegisterHooks(): boolean
{
    if(( globalThis as any )[HOOKS_REGISTERED])
    {
        return false;
    }

    const modApi = nodeModule as {
        registerHooks? : ( hooks: { resolve : typeof resolveSync, load : typeof loadSync }) => unknown
        register?      : ( specifier: string, parentURL?: string | URL ) => void
    };

    if( typeof modApi.registerHooks === 'function' )
    {
        ( globalThis as any )[HOOKS_REGISTERED] = true;
        modApi.registerHooks({
            resolve : resolveSync,
            load    : loadSync
        });

        return true;
    }

    if( typeof modApi.register === 'function' && isMainThread )
    {
        ( globalThis as any )[HOOKS_REGISTERED] = true;
        modApi.register( import.meta.url );

        return true;
    }

    return false;
}

if( isMainThread && !process.env.VITEST )
{
    installRegisterHooks();
}

( globalThis as any ).__WEBERGENCY_SERVER_REGISTER__ = true;
