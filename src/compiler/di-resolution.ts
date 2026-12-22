import {
    SyntaxKind,
    getAliasSymbol,
    getDecorators,
    getNodeText,
    getSymbolAtLocation,
    getSymbolName,
    getTypeAtLocation,
    getTypeSymbol,
    isCallExpression,
    isClassDeclaration,
    isComputedPropertyName,
    isConstructorDeclaration,
    isIdentifier,
    isNoSubstitutionTemplateLiteral,
    isNumericLiteral,
    isPropertyDeclaration,
    isStringLiteral,
    isTypeReferenceNode
} from '@webergency-utils/typechecker/ts-compat';
import { getSymbolDeclaration, resolveAliasedSymbol } from './compat.js';
import { hasDecoratorNamed, isStandaloneGuardClass, classImplementsInterface } from './decorator-config.js';

export function getBaseClass( classDecl: any, checker: any ): any | null
{
    if( !classDecl.heritageClauses ) { return null }

    for( const clause of classDecl.heritageClauses )
    {
        if( clause.token === SyntaxKind.ExtendsKeyword )
        {
            const typeNode = clause.types[0];

            if( typeNode )
            {
                const type = getTypeAtLocation( checker, typeNode );
                const symbol = getTypeSymbol( type ) || getAliasSymbol( type );
                const decl = getSymbolDeclaration( symbol );

                if( decl && isClassDeclaration( decl ))
                {
                    return decl;
                }
            }
        }
    }

    return null;
}

/** Resolves a parameter or property type symbol/AST node to a non-primitive DI token name. Handles default imports & aliased symbols. */
export function resolveTokenFromType( typeNode: any | undefined, type: any, checker: any ): string | null
{
    let symbol = getTypeSymbol( type ) || getAliasSymbol( type );

    if( !symbol && typeNode )
    {
        symbol = getSymbolAtLocation( checker, typeNode );
    }

    let name: string | undefined;

    if( symbol )
    {
        const targetSymbol = resolveAliasedSymbol( checker, symbol );

        name = getSymbolName( targetSymbol );

        if( name === 'default' )
        {
            const decl = getSymbolDeclaration( targetSymbol ) || getSymbolDeclaration( symbol );

            if( decl && isClassDeclaration( decl ) && decl.name )
            {
                name = decl.name.text;
            }
        }
    }

    if(( !name || name === 'default' ) && typeNode && isTypeReferenceNode( typeNode ))
    {
        const typeNameText = getNodeText( typeNode.typeName );

        if( typeNameText && typeNameText !== 'default' )
        {
            name = typeNameText;
        }
    }

    const primitives = ['Object', 'Function', 'String', 'Number', 'Boolean', 'any', 'unknown', 'never', 'default'];

    if( name && !primitives.includes( name ))
    {
        return name;
    }

    return null;
}

/**
 * Resolves an explicit `@Inject(...)` argument expression to a canonical DI token string.
 * Imported/aliased class identifiers resolve to the target class declaration's own name so
 * they match bootstrap registration (`import { DbService as Db } from ...` -> `'DbService'`).
 */
export function resolveInjectArgToken( arg: any, checker: any ): string
{
    if( isStringLiteral( arg ) || isNoSubstitutionTemplateLiteral( arg ))
    {
        return arg.text;
    }

    if( isIdentifier( arg ))
    {
        const symbol = resolveAliasedSymbol( checker, getSymbolAtLocation( checker, arg ));
        const decl = getSymbolDeclaration( symbol );

        if( decl && isClassDeclaration( decl ) && decl.name )
        {
            return decl.name.text;
        }

        return arg.text;
    }

    return getNodeText( arg );
}

/**
 * True when a parameter's type resolves to a class decorated with `@Injectable` / `@Controller`
 * or implementing `Guard` / `Interceptor` / `Middleware` — independent of file compilation order.
 */
export function isInjectableTypeSymbol( typeNode: any | undefined, type: any, checker: any ): boolean
{
    let symbol = getTypeSymbol( type ) || getAliasSymbol( type );

    if( !symbol && typeNode )
    {
        symbol = getSymbolAtLocation( checker, typeNode );
    }

    if( !symbol ) { return false }

    symbol = resolveAliasedSymbol( checker, symbol );

    const decl = getSymbolDeclaration( symbol );

    if( !decl || !isClassDeclaration( decl )) { return false }

    const decs = getDecorators( decl );

    return hasDecoratorNamed( decs, 'Injectable' )
        || hasDecoratorNamed( decs, 'Controller' )
        || isStandaloneGuardClass( decl )
        || classImplementsInterface( decl, 'Interceptor' )
        || classImplementsInterface( decl, 'Middleware' );
}

/** `@Inject( 'Token' )` wins; otherwise the parameter type name is the token. */
function resolveParamInjectionToken( param: any, checker: any ): string
{
    const decorators = getDecorators( param );

    if( decorators )
    {
        for( const dec of decorators )
        {
            const expr = dec.expression;
            const ident = isCallExpression( expr ) ? expr.expression : expr;

            if( isIdentifier( ident ) && ident.text === 'Inject' )
            {
                if( isCallExpression( expr ) && expr.arguments.length > 0 )
                {
                    return resolveInjectArgToken( expr.arguments[0], checker );
                }
            }
        }
    }

    // Fallback to type
    if( param.type )
    {
        const type = getTypeAtLocation( checker, param );
        const token = resolveTokenFromType( param.type, type, checker );

        if( token ) { return token }
    }

    return 'any';
}

function resolveConstructorDeps( constructorDecl: any, checker: any ): string[]
{
    return constructorDecl.parameters.map(( param: any ) => resolveParamInjectionToken( param, checker ));
}

/** A class without its own constructor inherits the base class dependency list. */
export function findConstructorDeps( classDecl: any, checker: any ): string[] | undefined
{
    const constructorDecl = classDecl.members.find( isConstructorDeclaration );

    if( constructorDecl )
    {
        return resolveConstructorDeps( constructorDecl, checker );
    }
    const baseClass = getBaseClass( classDecl, checker );

    if( baseClass )
    {
        return findConstructorDeps( baseClass, checker );
    }

    return undefined;
}

function extractPropertyKeyName( name: any ): string | null
{
    if( isIdentifier( name ) || isStringLiteral( name ) || isNumericLiteral( name ))
    {
        return name.text;
    }

    if( isComputedPropertyName( name ))
    {
        const expr = name.expression;

        if( isStringLiteral( expr ) || isNoSubstitutionTemplateLiteral( expr ) || isNumericLiteral( expr ))
        {
            return expr.text;
        }
    }

    return null;
}

export function resolvePropertyDeps( classDecl: any, checker: any ): Record<string, string>
{
    const deps: Record<string, string> = {};

    for( const member of classDecl.members )
    {
        if( isPropertyDeclaration( member ) && member.name )
        {
            const propName = extractPropertyKeyName( member.name );

            if( !propName ) { continue }

            const decorators = getDecorators( member );

            if( decorators )
            {
                for( const dec of decorators )
                {
                    const expr = dec.expression;
                    const ident = isCallExpression( expr ) ? expr.expression : expr;

                    if( isIdentifier( ident ) && ident.text === 'Inject' )
                    {
                        let token: string | undefined;

                        if( isCallExpression( expr ) && expr.arguments.length > 0 )
                        {
                            token = resolveInjectArgToken( expr.arguments[0], checker );
                        }

                        if( !token && member.type )
                        {
                            const type = getTypeAtLocation( checker, member );
                            const resolved = resolveTokenFromType( member.type, type, checker );

                            if( resolved ) { token = resolved }
                        }

                        if( token )
                        {
                            deps[propName] = token;
                        }
                    }
                }
            }
        }
    }

    return deps;
}
