import {
    EmitHint,
    NewLineKind,
    SyntaxKind,
    getDecorators,
    getDefaultSession,
    getNodeText,
    isArrayLiteralExpression,
    isCallExpression,
    isIdentifier,
    isMethodDeclaration,
    isNoSubstitutionTemplateLiteral,
    isNumericLiteral,
    isObjectLiteralExpression,
    isPrefixUnaryExpression,
    isPropertyAssignment,
    isShorthandPropertyAssignment,
    isStringLiteral
} from '@webergency-utils/typechecker/ts-compat';
import { mergeFileConfigs } from '../helpers/file-upload.js';

export const HTTP_METHOD_DECORATORS = ['Get', 'Post', 'Put', 'Delete', 'Patch', 'Head', 'Options', 'All', 'Ws', 'Sse', 'MessagePattern', 'EventPattern'];

export const PARAM_DECORATORS: Record<string, string> = {
    'Request'         : 'Request',
    'Response'        : 'Response',
    'Headers'         : 'Headers',
    'Header'          : 'Header',
    'Ip'              : 'Ip',
    'Url'             : 'Url',
    'Hostname'        : 'Hostname',
    'Path'            : 'Path',
    'Param'           : 'Param',
    'Params'          : 'Param',
    'Query'           : 'Query',
    'Body'            : 'Body',
    'RawBody'         : 'RawBody',
    'BodyHash'        : 'BodyHash',
    'Ctx'             : 'Context',
    'Context'         : 'Context',
    'ConnectedSocket' : 'WebSocket',
    'Payload'         : 'Body',
    'Peer'            : 'Peer',
    'Cookies'         : 'Cookies',
    'Cookie'          : 'Cookie',
    'File'            : 'File',
    'Files'           : 'Files'
};

/**
 * Turn a decorator argument into the plain value the AOT metadata should carry. Anything that
 * is not a literal is printed back to source and emitted verbatim as `__raw_code__`.
 */
export function parseExpression( expr: any, sourceFile: any ): any 
{
    if( isStringLiteral( expr ) || isNoSubstitutionTemplateLiteral( expr )) 
    {
        return expr.text;
    }

    if( isNumericLiteral( expr )) 
    {
        return Number( expr.text );
    }

    if( isPrefixUnaryExpression( expr ) && isNumericLiteral( expr.operand ))
    {
        if( expr.operator === SyntaxKind.MinusToken )
        {
            return -Number( expr.operand.text );
        }

        if( expr.operator === SyntaxKind.PlusToken )
        {
            return Number( expr.operand.text );
        }
    }

    if( expr.kind === SyntaxKind.TrueKeyword ) 
    {
        return true;
    }

    if( expr.kind === SyntaxKind.FalseKeyword ) 
    {
        return false;
    }

    if( expr.kind === SyntaxKind.NullKeyword ) 
    {
        return null;
    }

    if( isIdentifier( expr ) && expr.text === 'undefined' ) 
    {
        return undefined;
    }

    if( isArrayLiteralExpression( expr )) 
    {
        return expr.elements.map(( e: any ) => parseExpression( e, sourceFile ));
    }

    if( isObjectLiteralExpression( expr )) 
    {
        const obj: Record<string, any> = {};

        for( const prop of expr.properties ) 
        {
            if( isPropertyAssignment( prop )) 
            {
                const key = isIdentifier( prop.name ) || isStringLiteral( prop.name ) ? prop.name.text : getNodeText( prop.name, sourceFile );
                obj[key] = parseExpression( prop.initializer, sourceFile );
            }
            else if( isShorthandPropertyAssignment( prop ))
            {
                obj[prop.name.text] = { __raw_code__ : prop.name.text };
            }
        }

        return obj;
    }
  
    // Print expression to code for other node types
    const code = getDefaultSession().printNode( expr, sourceFile, {
        emitHint : EmitHint.Expression,
        newLine  : NewLineKind.LineFeed
    });

    return { __raw_code__ : code };
}

/** Unwrapped expression of a decorator (`@Foo()` -> `Foo`, `@Foo` -> `Foo`). */
export function decoratorIdent( decorator: any ): any
{
    const expr = decorator.expression;

    return isCallExpression( expr ) ? expr.expression : expr;
}

/** Find the first decorator whose unwrapped identifier matches `name`. */
export function findDecoratorNamed( decorators: readonly any[] | undefined, name: string ): any | null
{
    if( !decorators ){ return null }

    for( const d of decorators )
    {
        const ident = decoratorIdent( d );

        if( isIdentifier( ident ) && ident.text === name )
        {
            return d;
        }
    }

    return null;
}

/** True when any decorator on the node matches `name` (either `@Name` or `@Name(...)`). */
export function hasDecoratorNamed( decorators: readonly any[] | undefined, name: string ): boolean
{
    return findDecoratorNamed( decorators, name ) !== null;
}

/**
 * `@Cors` / `@Security` share a shape: bare usage means "on with defaults" (`{}`), a call
 * with an argument carries the config, and absence means "inherit".
 */
function extractConfigDecorator( name: string, decorators: readonly any[] | undefined, sourceFile: any ): any
{
    const d = findDecoratorNamed( decorators, name );

    if( !d ) { return undefined }

    if( isCallExpression( d.expression ) && d.expression.arguments.length > 0 ) 
    {
        return parseExpression( d.expression.arguments[0], sourceFile );
    }

    return {};
}

export function extractCorsConfig( decorators: readonly any[] | undefined, sourceFile: any ): any 
{
    return extractConfigDecorator( 'Cors', decorators, sourceFile );
}

export function extractSecurityConfig( decorators: readonly any[] | undefined, sourceFile: any ): any 
{
    return extractConfigDecorator( 'Security', decorators, sourceFile );
}

/**
 * Collect `@File` config from class/method decorators.
 * - `@File({ dest })` → top-level options
 * - `@File('avatar', { maxFileSize })` → `fields.avatar`
 * Multiple decorators merge (fields deep-merged).
 */
export function extractFileConfig( decorators: readonly any[] | undefined, sourceFile: any ): any
{
    if( !decorators ){ return undefined }

    let merged: any = undefined;

    for( const d of decorators )
    {
        const isCall = isCallExpression( d.expression );
        const ident = isCall ? d.expression.expression : d.expression;

        if( !isIdentifier( ident ) || ident.text !== 'File' ){ continue }

        if( !isCall )
        {
            merged = merged ? { ...merged } : {};

            continue;
        }

        const args = d.expression.arguments;

        if( args.length === 0 )
        {
            merged = merged ? { ...merged } : {};

            continue;
        }

        const first = parseExpression( args[0], sourceFile );

        if( typeof first === 'string' )
        {
            const fieldOpts = args.length > 1 ? parseExpression( args[1], sourceFile ) : {};
            merged = mergeFileConfigs([ merged, { fields : { [first] : fieldOpts || {} } }]);
        }
        else if( first && typeof first === 'object' )
        {
            merged = mergeFileConfigs([ merged, first ]);
        }
    }

    return merged;
}

/**
 * `@Reviver(fn)` / `@Reviver(null)`. Later decorator wins.
 * Bare `@Reviver` / `@Reviver()` are invalid (diagnosed in the analyzer) and ignored here.
 */
export function extractReviver( decorators: readonly any[] | undefined, sourceFile: any ): any
{
    if( !decorators ){ return undefined }

    let present = false;
    let value: any = undefined;

    for( const d of decorators )
    {
        if( !isCallExpression( d.expression )){ continue }

        const ident = d.expression.expression;

        if( !isIdentifier( ident ) || ident.text !== 'Reviver' ){ continue }

        if( d.expression.arguments.length === 0 ){ continue }

        present = true;
        value = parseExpression( d.expression.arguments[0], sourceFile );
    }

    return present ? value : undefined;
}

/** Later `@ResponseMode` wins, matching the original scan-to-the-end behaviour. */
export function extractResponseMode( decorators: readonly any[] | undefined ): string | undefined
{
    if( !decorators ) { return undefined }

    let mode: string | undefined;

    for( const d of decorators ) 
    {
        if( isCallExpression( d.expression ) && getNodeText( d.expression.expression ) === 'ResponseMode' ) 
        {
            const arg = d.expression.arguments[0];

            if( arg && isStringLiteral( arg )) 
            {
                mode = arg.text;
            }
        }
    }

    return mode;
}

/** `@Public` anywhere in the list drops every guard from the target. */
export function hasPublicDecorator( decorators: readonly any[] | undefined ): boolean
{
    return hasDecoratorNamed( decorators, 'Public' );
}

export function hasSeoDecorator( decorators: readonly any[] | undefined ): boolean
{
    return hasDecoratorNamed( decorators, 'Seo' );
}

export function hasInternalDecorator( decorators: readonly any[] | undefined ): boolean
{
    return hasDecoratorNamed( decorators, 'Internal' );
}

/** True when a class declaration implements an interface by name (e.g. `Guard` or `Interceptor`). */
export function classImplementsInterface( node: any, interfaceName: string ): boolean
{
    if( !node.heritageClauses ){ return false }

    for( const clause of node.heritageClauses )
    {
        if( clause.token !== SyntaxKind.ImplementsKeyword ){ continue }

        for( const typeNode of clause.types )
        {
            // TS 7.1 represents `implements Foo` entries with `typeName` (TypeReferenceNode) rather than `expression`.
            const target = typeNode.expression ?? typeNode.typeName;

            if( !target ){ continue }

            const text = getNodeText( target );

            if( text === interfaceName || text.endsWith( `.${interfaceName}` ))
            {
                return true;
            }
        }
    }

    return false;
}

/**
 * True when a class is a standalone Guard (`implements Guard` or has a `use` method with
 * parameter decorators) even if it omits `@Injectable()`.
 */
export function isStandaloneGuardClass( node: any ): boolean
{
    if( classImplementsInterface( node, 'Guard' ))
    {
        return true;
    }

    const useMethod = node.members.find(
        ( m: any ) => isMethodDeclaration( m ) && getNodeText( m.name ) === 'use'
    );

    if( !useMethod ){ return false }

    for( const param of useMethod.parameters )
    {
        const decs = getDecorators( param );

        if( decs && decs.length > 0 )
        {
            return true;
        }
    }

    return false;
}

/**
 * True when a class declaration carries a framework decorator (`@Controller`, `@Injectable`,
 * `@Module`) or is a standalone `Guard` / `Interceptor` / `Middleware`.
 */
export function isRelevantSourceClass( node: any ): boolean
{
    const decorators = getDecorators( node );

    if( hasDecoratorNamed( decorators, 'Controller' ) || hasDecoratorNamed( decorators, 'Injectable' ) || hasDecoratorNamed( decorators, 'Module' ))
    {
        return true;
    }

    return isStandaloneGuardClass( node )
        || classImplementsInterface( node, 'Interceptor' )
        || classImplementsInterface( node, 'Middleware' );
}

