import {
    CompatProgram,
    CompatSession,
    DiagnosticCategory,
    ModuleKind,
    ModuleResolutionKind,
    NewLineKind,
    ScriptKind,
    ScriptTarget,
    TypeFlags,
    createCompatSession,
    forEachChild,
    getDecorators,
    isClassDeclaration,
    isTs7,
    isVariableStatement,
    ts as ts56
} from '@webergency-utils/typechecker/ts-compat';

export {
    DiagnosticCategory,
    ModuleKind,
    ModuleResolutionKind,
    NewLineKind,
    ScriptKind,
    ScriptTarget,
    TypeFlags,
    createCompatSession,
    forEachChild,
    getDecorators,
    isClassDeclaration,
    isTs7,
    isVariableStatement
};

export type { CompatProgram, CompatSession };

export function withCompatSession<T>( fn: ( session: CompatSession ) => T, cwd?: string ): T
{
    const session = createCompatSession( cwd ? { cwd } : undefined );

    try
    {
        return fn( session );
    }
    finally
    {
        session.dispose();
    }
}

export function withCompatProgram<T>(
    rootNames       : readonly string[],
    compilerOptions : Record<string, any>,
    fn              : ( compatProgram: CompatProgram, session: CompatSession ) => T
): T
{
    return withCompatSession(( session ) =>
    {
        const compatProgram = session.createProgram({
            rootNames,
            compilerOptions
        });

        try
        {
            return fn( compatProgram, session );
        }
        finally
        {
            compatProgram.dispose();
        }
    });
}

export function runTransformFactories( sourceFile: any, factories: readonly any[]): any
{
    if( isTs7 )
    {
        let current = sourceFile;

        for( const factoryFn of factories )
        {
            current = factoryFn( undefined )( current );
        }

        return current;
    }

    const res = ts56!.transform( sourceFile, factories );

    try
    {
        return res.transformed[0];
    }
    finally
    {
        res.dispose();
    }
}

export function transformAndPrint(
    session    : CompatSession,
    sourceFile : any,
    factories  : readonly any[],
    options?   : Record<string, any>
): string
{
    if( isTs7 )
    {
        const transformed = runTransformFactories( sourceFile, factories );

        return session.printFile( transformed, options );
    }

    const res = ts56!.transform( sourceFile, factories );

    try
    {
        return session.printFile( res.transformed[0], options );
    }
    finally
    {
        res.dispose();
    }
}

export function emitWithBeforeFactories(
    compatProgram : CompatProgram,
    factories     : readonly any[],
    options?      : {
        files?     : readonly string[]
        writeFile? : ( fileName: string, text: string ) => void
        noEmit?    : boolean
    }
): { emitSkipped : boolean, diagnostics : readonly any[] }
{
    if( isTs7 )
    {
        return compatProgram.emitTransformed({
            files     : options?.files,
            noEmit    : options?.noEmit,
            writeFile : options?.writeFile,
            transform : ( sf: any ) => runTransformFactories( sf, factories )
        });
    }

    if( options?.files && options.files.length === 1 )
    {
        const sf = compatProgram.getSourceFile( options.files[0]);
        const res = compatProgram.program.emit(
            sf,
            options.writeFile,
            undefined,
            false,
            { before : factories }
        );

        return { emitSkipped : Boolean( res.emitSkipped ), diagnostics : res.diagnostics ?? [] };
    }

    const res = compatProgram.program.emit(
        undefined,
        options?.writeFile,
        undefined,
        undefined,
        { before : factories }
    );

    return { emitSkipped : Boolean( res.emitSkipped ), diagnostics : res.diagnostics ?? [] };
}

export function transpileToEsm( code: string, compilerOptions?: Record<string, any> ): string
{
    return withCompatSession(( session ) =>
    {
        return session.transpileModule( code, {
            compilerOptions : {
                target                 : ScriptTarget.ES2022,
                module                 : ModuleKind.ES2022,
                experimentalDecorators : true,
                ...compilerOptions
            }
        }).outputText;
    });
}
