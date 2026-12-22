#!/usr/bin/env node
/**
 * webergency-tsc — drop-in tsc wrapper that always applies the typechecker
 * transformer and the Webergency AOT transformer.
 *
 * Usage (same args as tsc):
 *   webergency-tsc -p tsconfig.json
 *   webergency-tsc --outDir dist src/index.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DiagnosticCategory,
    createCompatSession,
    isTs7,
    ts as ts56,
    version as tsVersion
} from '@webergency-utils/typechecker/ts-compat';
import { flattenDiagnosticMessage } from './compat.js';
import { resolveRootDir } from './root-dir.js';
import { createBeforeTransformers, readTsPatchPlugins, TsPatchPlugin } from './emit-transformers.js';

const args = process.argv.slice( 2 );

function printUsage()
{
    console.error( 'Usage: webergency-tsc [tsc options…]\n  Compiles TypeScript with the typechecker transformer and Webergency AOT (Symbol.for meta + validators).' );
}

if( args.includes( '-h' ) || args.includes( '--help' ))
{
    printUsage();
    process.exit( 0 );
}

if( args.includes( '-v' ) || args.includes( '--version' ))
{
    console.log( `webergency-tsc (TypeScript ${tsVersion})` );
    process.exit( 0 );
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

function run(): number
{
    let projectPath: string | undefined;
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

        passthrough.push( a );
    }

    const session = createCompatSession({ cwd : process.cwd() });

    try
    {
        const formatHost =
        {
            getCanonicalFileName : ( f: string ) => f,
            getCurrentDirectory  : () => ( ts56 ? ts56.sys.getCurrentDirectory() : process.cwd()),
            getNewLine           : () => ( ts56 ? ts56.sys.newLine : os.EOL )
        };

        const parsedCli = session.parseCommandLine( passthrough );

        if( parsedCli.errors?.length )
        {
            console.error( session.formatDiagnosticsWithColorAndContext( parsedCli.errors, formatHost ));

            return 1;
        }

        let options: Record<string, any> = { ...parsedCli.options };
        let rootNames: string[] = parsedCli.fileNames;
        let plugins: TsPatchPlugin[] = [];

        const configPath = projectPath
            ? resolveConfigFilePath( projectPath )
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

                return 1;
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

                return 1;
            }

            options = parsed.options;
            rootNames = parsed.fileNames;
            const fromParsed = readTsPatchPlugins( parsed.options );
            plugins = fromParsed.length > 0 ? fromParsed : readTsPatchPlugins( configFile.config?.compilerOptions );
        }
        else if( rootNames.length === 0 )
        {
            printUsage();

            return 1;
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

        const compatProgram = session.createProgram({
            rootNames,
            compilerOptions : options,
            host            : isTs7 ? undefined : session.createCompilerHost( options )
        });

        try
        {
            // Decorator problems arrive here during emit and are printed alongside tsc's own output.
            const aotDiagnostics: any[] = [];
            const noopWriteFile = () => {};
            const beforeFactories = createBeforeTransformers(
                compatProgram,
                { addDiagnostic : ( d ) => { aotDiagnostics.push( d ) } },
                plugins,
                configDir
            );

            const emitResult = isTs7
                ? compatProgram.emitTransformed({
                    noEmit    : isNoEmit,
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
                    isNoEmit ? noopWriteFile : undefined,
                    undefined,
                    undefined,
                    {
                        before : beforeFactories
                    }
                );

            const diagnostics = [
                ...compatProgram.getPreEmitDiagnostics(),
                ...( emitResult.diagnostics ?? []),
                ...aotDiagnostics
            ];

            if( diagnostics.length )
            {
                console.error( session.formatDiagnosticsWithColorAndContext( diagnostics, formatHost ));
            }

            if(( !isNoEmit && emitResult.emitSkipped ) || diagnostics.some(( d: any ) => d.category === DiagnosticCategory.Error ))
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

process.exit( run());
