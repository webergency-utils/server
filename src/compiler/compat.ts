import {
    SymbolFlags,
    getAliasSymbol,
    getSymbolDeclarations,
    getSymbolFlags,
    getSymbolName,
    getSymbolValueDeclaration,
    getTypeSymbol,
    getNodeText,
    isIdentifier,
    isNumericLiteral,
    isStringLiteral
} from '@webergency-utils/typechecker/ts-compat';

/**
 * Retrieve the TypeChecker from a TS 5/6 `ts.Program`, a TS 7.1+ `Program`,
 * or a `ts-compat` `CompatProgram`.
 */
export function getProgramChecker( program: any ): any
{
    if( program?.checker )
    {
        return program.checker;
    }

    if( typeof program?.getTypeChecker === 'function' )
    {
        return program.getTypeChecker();
    }

    if( typeof program?.getProject === 'function' )
    {
        return program.getProject().checker;
    }

    throw new Error( 'Unsupported program object: could not obtain TypeChecker.' );
}

/** Retrieve all SourceFiles from a TS 5/6, TS 7.1+, or `CompatProgram` instance. */
export function getProgramSourceFiles( program: any ): readonly any[]
{
    if( typeof program?.getSourceFiles === 'function' )
    {
        return program.getSourceFiles();
    }

    if( typeof program?.getSourceFileNames === 'function' )
    {
        return program.getSourceFileNames()
            .map(( name: string ) => program.getSourceFile( name ))
            .filter( Boolean );
    }

    return [];
}

/** Canonical WeakMap key so `CompatProgram` and its wrapped native `program` share analysis state. */
export function getProgramCacheKey( program: any ): object
{
    return ( program && typeof program === 'object' && program.program ) ? program.program : program;
}

/** Resolve the primary AST declaration of a symbol on TS 5/6 and TS 7.1+. */
export function getSymbolDeclaration( symbol: any ): any | undefined
{
    if( !symbol ){ return undefined }

    return getSymbolValueDeclaration( symbol ) || getSymbolDeclarations( symbol )[0];
}

/** Read a type's alias or symbol name without relying on `escapedName`. */
export function getTypeName( type: any ): string
{
    return getSymbolName( getAliasSymbol( type )) || getSymbolName( getTypeSymbol( type ));
}

/** Safely follow `SymbolFlags.Alias` links on TS 5/6 and TS 7.1+. */
export function resolveAliasedSymbol( checker: any, symbol: any ): any
{
    if( !symbol ){ return undefined }

    if( getSymbolFlags( symbol ) & SymbolFlags.Alias )
    {
        try
        {
            const aliased = checker.getAliasedSymbol( symbol );

            if( aliased ){ return aliased }
        }
        catch{}
    }

    return symbol;
}

/** Extract static text from an identifier/string/numeric node without requiring `sourceFile` when trivial. */
export function getMemberNameText( name: any, sourceFile?: any ): string
{
    if( isIdentifier( name ) || isStringLiteral( name ) || isNumericLiteral( name ))
    {
        return name.text;
    }

    return getNodeText( name, sourceFile );
}

/** Pure (session-free) diagnostic message flattener supporting string, TS 5/6, and TS 7.1+ chains. */
export function flattenDiagnosticMessage( messageText: any, newLine: string = '\n' ): string
{
    if( messageText === undefined || messageText === null ){ return '' }

    if( typeof messageText === 'string' ){ return messageText }

    if( typeof messageText === 'object' )
    {
        if( typeof messageText.text === 'string' )
        {
            let out = messageText.text;

            for( const child of messageText.messageChain ?? [])
            {
                out += `${newLine}  ${flattenDiagnosticMessage( child, newLine )}`;
            }

            return out;
        }

        if( messageText.messageText !== undefined )
        {
            let out = flattenDiagnosticMessage( messageText.messageText, newLine );

            for( const next of messageText.next ?? [])
            {
                out += `${newLine}  ${flattenDiagnosticMessage( next, newLine )}`;
            }

            return out;
        }
    }

    return String( messageText );
}
