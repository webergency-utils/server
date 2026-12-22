#!/usr/bin/env node
/**
 * webergency-tsc — drop-in tsc wrapper that always applies the typechecker
 * transformer, static constraint diagnostics (TS90001-TS90003), and the
 * Webergency AOT transformer.
 *
 * Usage (same args as tsc):
 *   webergency-tsc -p tsconfig.json
 *   webergency-tsc -w -p tsconfig.json
 *   webergency-tsc --outDir dist src/index.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DiagnosticCategory,
    createCompatSession,
    isDeclarationFile,
    isTs7,
    ts as ts56,
    version as tsVersion,
    type CompatProgram,
    type CompatSession
} from '@webergency-utils/typechecker/ts-compat';
import { collectStaticConstraintDiagnostics } from '@webergency-utils/typechecker/transformer';
import { flattenDiagnosticMessage } from './compat.js';
import { resolveRootDir } from './root-dir.js';
import { createBeforeTransformers, readTsPatchPlugins, TsPatchPlugin } from './emit-transformers.js';

const NODE_MODULES_RE = /(?:^|[/\\])node_modules(?:[/\\]|$)/;
const GIT_DIR_RE = /(?:^|[/\\])\.git(?:[/\\]|$)/;
const TS_SOURCE_EXT_RE = /\.[cm]?tsx?$/;
const WATCH_DEBOUNCE_MS = 60;

interface CliFlags
{
    projectPath?        : string
    passthrough         : string[]
    watch               : boolean
    preserveWatchOutput : boolean
    staticChecks        : boolean
    staticCheckSeverity : 'error' | 'warning'
}

interface LoadedBuildConfig
{
    options     : Record<string, any>
    rootNames   : string[]
    plugins     : TsPatchPlugin[]
    configPath? : string
    configDir   : string
    isNoEmit    : boolean
}

function printUsage(): void
{
    console.error(
        'Usage: webergency-tsc [tsc options…]\n' +
        '  Compiles TypeScript with the typechecker transformer, static constraint\n' +
        '  diagnostics (TS90001-TS90003), and Webergency AOT (Symbol.for meta + validators).\n' +
        '\n' +
        'Additional options:\n' +
        '  -w, --watch                               Watch files and rebuild incrementally\n' +
        '  --preserveWatchOutput                     Do not clear console output between watch runs\n' +
        '  --no-static-checks                        Disable static constraint diagnostics\n' +
        '  --static-check-severity <error|warning>   Static check severity (default: error)'
    );
}

function resolveConfigFilePath( rawProject: string ): string
{
    const resolved = path.resolve( process.cwd(), rawProject );

    try
    {
        if( fs.existsSync( resolved ) && fs.statSync( resolved ).isDirectory())
        {
            return path.join( resolved, 'tsconfig.json' );
        }
    }
    catch{}

    return resolved;
}

function formatTimestamp(): string
{
    const now = new Date();
    const pad = ( n: number ) => String( n ).padStart( 2, '0' );

    return `${pad( now.getHours())}:${pad( now.getMinutes())}:${pad( now.getSeconds())}`;
}

function parseFlags( args: string[]): CliFlags | number
{
    if( args.includes( '-h' ) || args.includes( '--help' ))
    {
        printUsage();

        return 0;
    }

    if( args.includes( '-v' ) || args.includes( '--version' ))
    {
        console.log( `webergency-tsc (TypeScript ${tsVersion})` );

        return 0;
    }

    let projectPath: string | undefined;
    let watch = false;
    let preserveWatchOutput = false;
    let staticChecks = true;
    let staticCheckSeverity: 'error' | 'warning' = 'error';
    const passthrough: string[] = [];

    for( let i = 0; i < args.length; i++ )
    {
        const a = args[i];

        if( a === '-p' || a === '--project' )
        {
            projectPath = args[++i];

            if( !projectPath )
            {
                printUsage();

                return 1;
            }
            continue;
        }

        if( a.startsWith( '--project=' ))
        {
            projectPath = a.slice( '--project='.length );

            if( !projectPath )
            {
                printUsage();

                return 1;
            }
            continue;
        }

        if( a.startsWith( '-p=' ))
        {
            projectPath = a.slice( '-p='.length );

            if( !projectPath )
            {
                printUsage();

                return 1;
            }
            continue;
        }

        if( a === '-w' || a === '--watch' )
        {
            watch = true;
            continue;
        }

        if( a === '--preserveWatchOutput' )
        {
            preserveWatchOutput = true;
            continue;
        }

        if( a === '--no-static-checks' )
        {
            staticChecks = false;
            continue;
        }

        if( a === '--static-check-severity' || a.startsWith( '--static-check-severity=' ))
        {
            const raw = a === '--static-check-severity'
                ? args[++i]
                : a.slice( '--static-check-severity='.length );

            if( raw !== 'error' && raw !== 'warning' )
            {
                console.error( `Invalid --static-check-severity value "${raw ?? ''}". Expected "error" or "warning".` );

                return 1;
            }

            staticCheckSeverity = raw;
            continue;
        }

        passthrough.push( a );
    }

    return {
        projectPath,
        passthrough,
        watch,
        preserveWatchOutput,
        staticChecks,
        staticCheckSeverity
    };
}

function loadBuildConfig(
    session    : CompatSession,
    formatHost : Record<string, any>,
    flags      : CliFlags
): LoadedBuildConfig | null
{
    const parsedCli = session.parseCommandLine( flags.passthrough );

    if( parsedCli.errors?.length )
    {
        console.error( session.formatDiagnosticsWithColorAndContext( parsedCli.errors, formatHost ));

        return null;
    }

    let options: Record<string, any> = { ...parsedCli.options };
    let rootNames: string[] = parsedCli.fileNames;
    let plugins: TsPatchPlugin[] = [];

    const configPath = flags.projectPath
        ? resolveConfigFilePath( flags.projectPath )
        : ( rootNames.length === 0
            ? session.findConfigFile( process.cwd(), ( f ) => fs.existsSync( f ), 'tsconfig.json' )
            : undefined );

    let configDir = process.cwd();

    if( configPath )
    {
        configDir = path.dirname( configPath );
        const configFile = session.readConfigFile( configPath );

        if( configFile.error )
        {
            console.error( flattenDiagnosticMessage( configFile.error.messageText ?? configFile.error, '\n' ));

            return null;
        }

        const parsed = session.parseJsonConfigFileContent(
            configFile.config,
            configDir,
            parsedCli.options,
            configPath
        );

        if( parsed.errors?.length )
        {
            console.error( parsed.errors.map(( e: any ) => flattenDiagnosticMessage( e.messageText ?? e, '\n' )).join( '\n' ));

            return null;
        }

        options = parsed.options;
        rootNames = parsed.fileNames;
        const fromParsed = readTsPatchPlugins( parsed.options );
        plugins = fromParsed.length > 0 ? fromParsed : readTsPatchPlugins( configFile.config?.compilerOptions );
    }
    else if( rootNames.length === 0 )
    {
        printUsage();

        return null;
    }

    const resolvedRootDir = resolveRootDir( options.rootDir, rootNames, configDir );

    if( resolvedRootDir )
    {
        options.rootDir = resolvedRootDir;
    }

    options.experimentalDecorators = options.experimentalDecorators ?? true;

    const isNoEmit = Boolean( options.noEmit );

    if( isNoEmit )
    {
        // Temporarily clear noEmit so TypeScript runs custom before-transformers for AOT diagnostics,
        // while suppressing all disk writes via a no-op writeFile callback.
        options = { ...options, noEmit : false };
    }

    return {
        options,
        rootNames,
        plugins,
        configPath,
        configDir,
        isNoEmit
    };
}

function compileOnce(
    compatProgram : CompatProgram,
    session       : CompatSession,
    formatHost    : Record<string, any>,
    config        : LoadedBuildConfig,
    flags         : CliFlags
): { errorCount : number, emitSkipped : boolean }
{
    // Capture TypeScript's own pre-emit diagnostics before custom transformers
    // or static constraint walks query the checker (which can otherwise surface
    // unrelated JSDoc @link errors in TS 6's cached semantic diagnostics).
    const preEmitDiagnostics = compatProgram.getPreEmitDiagnostics();

    const aotDiagnostics: any[] = [];
    const noopWriteFile = () => {};
    const beforeFactories = createBeforeTransformers(
        compatProgram,
        { addDiagnostic : ( d ) => { aotDiagnostics.push( d ) } },
        config.plugins,
        config.configDir,
        { skipStaticDiagnostics : true }
    );

    const emitResult = isTs7
        ? compatProgram.emitTransformed({
            noEmit    : config.isNoEmit,
            transform : ( sourceFile: any ) =>
            {
                let current = sourceFile;

                for( const factoryFn of beforeFactories )
                {
                    current = factoryFn( undefined )( current );
                }

                return current;
            },
            writeFile : ( fileName: string, text: string ) =>
            {
                fs.mkdirSync( path.dirname( fileName ), { recursive : true });
                fs.writeFileSync( fileName, text );
            }
        })
        : compatProgram.program.emit(
            undefined,
            config.isNoEmit ? noopWriteFile : undefined,
            undefined,
            undefined,
            {
                before : beforeFactories
            }
        );

    const staticDiagnostics: any[] = [];

    if( flags.staticChecks )
    {
        const targetCategory = flags.staticCheckSeverity === 'warning'
            ? DiagnosticCategory.Warning
            : DiagnosticCategory.Error;

        for( const sf of compatProgram.getSourceFiles())
        {
            if( !sf || isDeclarationFile( sf )){ continue }

            const norm = String( sf.fileName ?? '' ).replace( /\\/g, '/' );

            if( NODE_MODULES_RE.test( norm )){ continue }

            const found = collectStaticConstraintDiagnostics( sf, compatProgram.checker );

            for( const d of found )
            {
                staticDiagnostics.push({ ...d, source : undefined, category : targetCategory });
            }
        }
    }

    const diagnostics = [
        ...preEmitDiagnostics,
        ...( emitResult.diagnostics ?? []),
        ...aotDiagnostics,
        ...staticDiagnostics
    ];

    if( diagnostics.length )
    {
        console.error( session.formatDiagnosticsWithColorAndContext( diagnostics, formatHost ));
    }

    const errorCount = diagnostics.filter(( d: any ) => d.category === DiagnosticCategory.Error ).length;

    return {
        errorCount,
        emitSkipped : Boolean( emitResult.emitSkipped )
    };
}

function isInsideDir( filePath: string, dirPath: string ): boolean
{
    const rel = path.relative( dirPath, filePath );

    return rel === '' || ( !rel.startsWith( '..' ) && !path.isAbsolute( rel ));
}

function collectIgnoredOutputDirs( config: LoadedBuildConfig ): string[]
{
    const dirs: string[] = [];

    if( typeof config.options.outDir === 'string' && config.options.outDir.length > 0 )
    {
        dirs.push( path.resolve( config.configDir, config.options.outDir ));
    }

    if( typeof config.options.declarationDir === 'string' && config.options.declarationDir.length > 0 )
    {
        dirs.push( path.resolve( config.configDir, config.options.declarationDir ));
    }

    return dirs;
}

function collectWatchRoots( config: LoadedBuildConfig ): string[]
{
    const roots = new Set<string>();

    if( config.configPath )
    {
        roots.add( path.resolve( config.configDir ));
    }

    for( const fileName of config.rootNames )
    {
        const dir = path.dirname( path.resolve( fileName ));
        let covered = false;

        for( const existing of roots )
        {
            if( isInsideDir( dir, existing ))
            {
                covered = true;
                break;
            }
        }

        if( !covered )
        {
            roots.add( dir );
        }
    }

    if( roots.size === 0 )
    {
        roots.add( path.resolve( config.configDir ));
    }

    return [ ...roots ];
}

function createWatchers(
    roots    : readonly string[],
    onChange : ( fullPath: string ) => void
): fs.FSWatcher[]
{
    const watchers: fs.FSWatcher[] = [];
    const watchedDirs = new Set<string>();

    const attach = ( dir: string, recursive: boolean ): boolean =>
    {
        const resolvedDir = path.resolve( dir );

        if( watchedDirs.has( resolvedDir ) || !fs.existsSync( resolvedDir )){ return true }

        try
        {
            const watcher = fs.watch( resolvedDir, { recursive }, ( _event, filename ) =>
            {
                if( !filename ){ return }

                const fullPath = path.resolve( resolvedDir, String( filename ));
                onChange( fullPath );
            });
            watcher.on( 'error', () => {});
            watchers.push( watcher );
            watchedDirs.add( resolvedDir );

            return true;
        }
        catch
        {
            return false;
        }
    };

    const attachFallbackTree = ( dir: string ): void =>
    {
        if( NODE_MODULES_RE.test( dir ) || GIT_DIR_RE.test( dir )){ return }

        attach( dir, false );

        try
        {
            for( const entry of fs.readdirSync( dir, { withFileTypes : true }))
            {
                if( entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git' )
                {
                    attachFallbackTree( path.join( dir, entry.name ));
                }
            }
        }
        catch{}
    };

    for( const root of roots )
    {
        if( !attach( root, true ))
        {
            attachFallbackTree( root );
        }
    }

    return watchers;
}

function runWatch(
    session    : CompatSession,
    formatHost : Record<string, any>,
    flags      : CliFlags,
    initial    : LoadedBuildConfig
): Promise<number>
{
    return new Promise(( resolve ) =>
    {
        let config = initial;
        let compatProgram = session.createProgram({
            rootNames       : config.rootNames,
            compilerOptions : config.options,
            host            : isTs7 ? undefined : session.createCompilerHost( config.options )
        });

        let knownFiles = new Set<string>( config.rootNames.map( f => path.resolve( f )));
        let ignoredOutputDirs = collectIgnoredOutputDirs( config );
        let debounceTimer: ReturnType<typeof setTimeout> | undefined;
        let closed = false;
        let configChanged = false;
        const pendingFiles = new Set<string>();

        const printStatus = ( errorCount: number ) =>
        {
            const label = errorCount === 1 ? 'error' : 'errors';
            console.log( `[${formatTimestamp()}] Found ${errorCount} ${label}. Watching for file changes.` );
        };

        const runBuild = () =>
        {
            if( !flags.preserveWatchOutput && process.stdout.isTTY )
            {
                process.stdout.write( '\x1Bc' );
            }

            const result = compileOnce( compatProgram, session, formatHost, config, flags );
            printStatus( result.errorCount );
        };

        const normalizedConfigPath = config.configPath ? path.resolve( config.configPath ) : undefined;

        const scheduleRebuild = () =>
        {
            if( debounceTimer ){ clearTimeout( debounceTimer ) }

            debounceTimer = setTimeout(() =>
            {
                debounceTimer = undefined;

                if( closed ){ return }

                const files = [ ...pendingFiles ];
                pendingFiles.clear();
                const shouldReloadConfig = configChanged;
                configChanged = false;

                const changedFiles: string[] = [];
                const createdFiles: string[] = [];
                const deletedFiles: string[] = [];

                for( const file of files )
                {
                    const exists = fs.existsSync( file );
                    const wasKnown = knownFiles.has( file );

                    if( exists && !wasKnown )
                    {
                        createdFiles.push( file );
                    }
                    else if( !exists && wasKnown )
                    {
                        deletedFiles.push( file );
                    }
                    else
                    {
                        changedFiles.push( file );
                    }
                }

                let nextRootNames: string[] | undefined;
                let nextCompilerOptions: Record<string, any> | undefined;

                if( shouldReloadConfig || createdFiles.length > 0 || deletedFiles.length > 0 )
                {
                    const reloaded = loadBuildConfig( session, formatHost, flags );

                    if( !reloaded )
                    {
                        console.log( `[${formatTimestamp()}] Waiting for valid configuration...` );

                        return;
                    }

                    config = reloaded;
                    nextRootNames = reloaded.rootNames;
                    nextCompilerOptions = reloaded.options;
                    knownFiles = new Set<string>( reloaded.rootNames.map( f => path.resolve( f )));
                    ignoredOutputDirs = collectIgnoredOutputDirs( reloaded );
                }

                const prevProgram = compatProgram;

                try
                {
                    compatProgram = prevProgram.update({
                        changedFiles,
                        createdFiles,
                        deletedFiles,
                        invalidateAll   : shouldReloadConfig,
                        rootNames       : nextRootNames,
                        compilerOptions : nextCompilerOptions
                    });
                    prevProgram.dispose();
                    runBuild();
                }
                catch( err )
                {
                    console.error( err instanceof Error ? err.message : String( err ));
                    printStatus( 1 );
                }
            }, WATCH_DEBOUNCE_MS );
        };

        const watchers = createWatchers( collectWatchRoots( config ), ( fullPath ) =>
        {
            const norm = fullPath.replace( /\\/g, '/' );

            if( NODE_MODULES_RE.test( norm ) || GIT_DIR_RE.test( norm )){ return }

            if( ignoredOutputDirs.some( dir => isInsideDir( fullPath, dir ))){ return }

            if( normalizedConfigPath && fullPath === normalizedConfigPath )
            {
                configChanged = true;
                scheduleRebuild();

                return;
            }

            if( !TS_SOURCE_EXT_RE.test( norm )){ return }

            pendingFiles.add( fullPath );
            scheduleRebuild();
        });

        const shutdown = () =>
        {
            if( closed ){ return }

            closed = true;

            if( debounceTimer ){ clearTimeout( debounceTimer ) }

            for( const watcher of watchers )
            {
                try
                {
                    watcher.close();
                }
                catch{}
            }

            process.off( 'SIGINT', shutdown );
            process.off( 'SIGTERM', shutdown );
            compatProgram.dispose();
            resolve( 0 );
        };

        process.once( 'SIGINT', shutdown );
        process.once( 'SIGTERM', shutdown );

        console.log( `[${formatTimestamp()}] Starting webergency-tsc in watch mode...` );
        runBuild();
    });
}

async function main(): Promise<number>
{
    const parsedFlags = parseFlags( process.argv.slice( 2 ));

    if( typeof parsedFlags === 'number' ){ return parsedFlags }

    const session = createCompatSession({ cwd : process.cwd() });

    try
    {
        const formatHost =
        {
            getCanonicalFileName : ( f: string ) => f,
            getCurrentDirectory  : () => ( ts56 ? ts56.sys.getCurrentDirectory() : process.cwd()),
            getNewLine           : () => ( ts56 ? ts56.sys.newLine : os.EOL )
        };

        const config = loadBuildConfig( session, formatHost, parsedFlags );

        if( !config ){ return 1 }

        if( parsedFlags.watch || config.options.watch )
        {
            return await runWatch( session, formatHost, parsedFlags, config );
        }

        const compatProgram = session.createProgram({
            rootNames       : config.rootNames,
            compilerOptions : config.options,
            host            : isTs7 ? undefined : session.createCompilerHost( config.options )
        });

        try
        {
            const result = compileOnce( compatProgram, session, formatHost, config, parsedFlags );

            if(( !config.isNoEmit && result.emitSkipped ) || result.errorCount > 0 )
            {
                return 1;
            }

            console.log( '✔ webergency-tsc emit complete' );

            return 0;
        }
        finally
        {
            compatProgram.dispose();
        }
    }
    finally
    {
        session.dispose();
    }
}

void main().then(( code ) => { process.exit( code ) });
