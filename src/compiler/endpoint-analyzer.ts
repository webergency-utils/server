import {
    SyntaxKind,
    TypeFlags,
    canHaveDecorators,
    createSyntheticUnionType,
    factory,
    forEachChild,
    getDecorators,
    getNodeText,
    getPropertiesOfType,
    getPropertyOfType,
    getReturnTypeOfSignature,
    getSignatureFromDeclaration,
    getSymbolAtLocation,
    getSymbolName,
    getTypeArguments,
    getTypeAtLocation,
    getTypeFlags,
    getTypeOfSymbolAtLocation,
    getTypeSymbol,
    getUndefinedType,
    getUnionOrIntersectionTypes,
    isArrayLiteralExpression,
    isArrowFunction,
    isCallExpression,
    isClassDeclaration,
    isClassExpression,
    isFunctionDeclaration,
    isFunctionExpression,
    isIdentifier,
    isMethodDeclaration,
    isNoSubstitutionTemplateLiteral,
    isNumericLiteral,
    isObjectLiteralExpression,
    isOmittedExpression,
    isPrivateIdentifier,
    isPropertyAccessExpression,
    isPropertyAssignment,
    isPropertyDeclaration,
    isReturnStatement,
    isStringLiteral,
    isTs7,
    isTypeAssignableTo,
    isUnionType,
    typeToString,
    visitEachChild,
    visitNode
} from '@webergency-utils/typechecker/ts-compat';
import {
    getProgramCacheKey,
    getProgramChecker,
    getProgramSourceFiles,
    getSymbolDeclaration,
    getTypeName,
    resolveAliasedSymbol
} from './compat.js';
import { buildValidator, buildSerializer, generateHash } from '@webergency-utils/typechecker/transformer';
import type { ValidationMode } from '@webergency-utils/typechecker';

import { ProjectRegistry, ModuleGraphInfo } from './registry.js';
import {
    HTTP_METHOD_DECORATORS,
    findDecoratorNamed,
    hasDecoratorNamed,
    extractCorsConfig,
    extractSecurityConfig,
    extractFileConfig,
    extractReviver,
    extractResponseMode,
    hasPublicDecorator,
    hasSeoDecorator,
    hasInternalDecorator,
    isStandaloneGuardClass,
    classImplementsInterface,
    isRelevantSourceClass,
    parseExpression
} from './decorator-config.js';
import { mergeFileConfigs } from '../helpers/file-upload.js';
import { mergeOptionObjects } from '../helpers/security.js';
import { unwrapSsePayloadType } from './sse-types.js';
import { findConstructorDeps, resolvePropertyDeps } from './di-resolution.js';
import { MetadataCollector, applyDirectives, byName, guardName } from './metadata-collector.js';
import { DiagnosticReporter, DiagnosticCode } from './diagnostics.js';

const MODULE_GRAPH_KEYS = [ 'controllers', 'providers', 'guards', 'interceptors', 'imports', 'exports' ] as const;

function extractClassReferences( expr: any ): any[]
{
    if( !isArrayLiteralExpression( expr )){ return [] }

    return expr.elements.filter(( el: any ) => !isOmittedExpression( el ));
}

function extractScopeValue( expr: any ): number | undefined
{
    if( isPropertyAccessExpression( expr ))
    {
        const member = expr.name.text;

        if( member === 'SINGLETON' ){ return 0 }

        if( member === 'TRANSIENT' ){ return 1 }

        if( member === 'REQUEST' ){ return 2 }
    }

    if( isNumericLiteral( expr ))
    {
        return Number( expr.text );
    }

    return undefined;
}

function extractInjectableScope( injectableDec: any ): number | undefined
{
    if( !isCallExpression( injectableDec.expression )){ return undefined }

    const arg = injectableDec.expression.arguments[0];

    if( !arg || !isObjectLiteralExpression( arg )){ return undefined }

    for( const prop of arg.properties )
    {
        if( !isPropertyAssignment( prop )){ continue }

        const name = isIdentifier( prop.name ) ? prop.name.text : '';

        if( name !== 'scope' ){ continue }

        const scope = extractScopeValue( prop.initializer );

        if( scope !== undefined ){ return scope }
    }

    return undefined;
}

function extractControllerOptions( controllerDec: any ): { path : string, scope? : number }
{
    if( !isCallExpression( controllerDec.expression ) || controllerDec.expression.arguments.length === 0 )
    {
        return { path : '' };
    }

    const arg = controllerDec.expression.arguments[0];

    if( isStringLiteral( arg ) || isNoSubstitutionTemplateLiteral( arg ))
    {
        return { path : arg.text };
    }

    if( isObjectLiteralExpression( arg ))
    {
        let prefixPath = '';
        let scope: number | undefined;

        for( const prop of arg.properties )
        {
            if( !isPropertyAssignment( prop )){ continue }

            const propName = isIdentifier( prop.name ) || isStringLiteral( prop.name ) ? prop.name.text : '';

            if( propName === 'path' && ( isStringLiteral( prop.initializer ) || isNoSubstitutionTemplateLiteral( prop.initializer )))
            {
                prefixPath = prop.initializer.text;
            }
            else if( propName === 'scope' )
            {
                scope = extractScopeValue( prop.initializer );
            }
        }

        return { path : prefixPath, scope };
    }

    return { path : '' };
}

function normalizeRoutePath( prefix: string, routePath: string ): string
{
    const cleanPrefix = prefix.trim().replace( /^\/+|\/+$/g, '' );
    const cleanRoute = routePath.trim().replace( /^\/+|\/+$/g, '' );

    if( !cleanPrefix && !cleanRoute )
    {
        return '/';
    }

    if( !cleanPrefix )
    {
        return `/${cleanRoute}`;
    }

    if( !cleanRoute )
    {
        return `/${cleanPrefix}`;
    }

    return `/${cleanPrefix}/${cleanRoute}`;
}

interface ParsedModuleSummary {
    name              : string
    global            : boolean
    localTokens       : Set<string>
    imports           : Set<string>
    hasDynamicImports : boolean
    exports           : Set<string>
    exportNodes       : Map<string, any>
    hostNodes         : Array<{ name : string, decl : any, refNode : any }>
}

const programModuleSummariesCache = new WeakMap<object, Map<string, ParsedModuleSummary>>();

function extractProviderTokenName( expr: any ): string | null
{
    if( isIdentifier( expr )){ return expr.text }

    if( isStringLiteral( expr )){ return expr.text }

    if( isObjectLiteralExpression( expr ))
    {
        for( const prop of expr.properties )
        {
            if( isPropertyAssignment( prop ) && isIdentifier( prop.name ) && prop.name.text === 'token' )
            {
                if( isStringLiteral( prop.initializer ) || isIdentifier( prop.initializer ))
                {
                    return prop.initializer.text;
                }
            }
        }
    }

    return null;
}

function resolveClassDeclarationFromExpr( expr: any, checker: any ): any | null
{
    const targetExpr = isObjectLiteralExpression( expr )
        ? (( expr.properties.find(
            ( p: any ) => isPropertyAssignment( p ) && isIdentifier( p.name ) && p.name.text === 'class'
        ) as any )?.initializer ?? expr )
        : expr;

    const sym = getSymbolAtLocation( checker, targetExpr );
    const resolvedSym = resolveAliasedSymbol( checker, sym );
    const decl = getSymbolDeclaration( resolvedSym );

    if( decl && isClassDeclaration( decl ))
    {
        return decl;
    }

    const type = getTypeAtLocation( checker, targetExpr );
    const typeDecl = getSymbolDeclaration( getTypeSymbol( type ));

    return ( typeDecl && isClassDeclaration( typeDecl )) ? typeDecl : null;
}

function parseModuleSummary( stmt: any, checker: any ): ParsedModuleSummary | undefined
{
    if( !stmt.name ){ return undefined }

    const decorators = getDecorators( stmt );
    const moduleDec = findDecoratorNamed( decorators, 'Module' );

    if( !moduleDec || !isCallExpression( moduleDec.expression )){ return undefined }

    const modName = stmt.name.text;
    const summary: ParsedModuleSummary = {
        name              : modName,
        global            : hasDecoratorNamed( decorators, 'Global' ),
        localTokens       : new Set([ modName ]),
        imports           : new Set(),
        hasDynamicImports : false,
        exports           : new Set(),
        exportNodes       : new Map(),
        hostNodes         : []
    };

    const arg = moduleDec.expression.arguments[0];

    if( !arg || !isObjectLiteralExpression( arg )){ return summary }

    for( const prop of arg.properties )
    {
        if( !isPropertyAssignment( prop ) || !isIdentifier( prop.name )){ continue }

        const key = prop.name.text;
        const elems = extractClassReferences( prop.initializer );

        if( key === 'providers' || key === 'controllers' || key === 'guards' || key === 'interceptors' )
        {
            for( const el of elems )
            {
                const tok = extractProviderTokenName( el );

                if( tok ){ summary.localTokens.add( tok ) }

                const clsDecl = resolveClassDeclarationFromExpr( el, checker );

                if( clsDecl && clsDecl.name )
                {
                    summary.hostNodes.push({ name : clsDecl.name.text, decl : clsDecl, refNode : el });
                }
            }
        }
        else if( key === 'imports' )
        {
            for( const el of elems )
            {
                if( isIdentifier( el ))
                {
                    summary.imports.add( el.text );
                }
                else
                {
                    summary.hasDynamicImports = true;
                }
            }
        }
        else if( key === 'exports' )
        {
            for( const el of elems )
            {
                const tok = extractProviderTokenName( el );

                if( tok )
                {
                    summary.exports.add( tok );
                    summary.exportNodes.set( tok, el );
                }
            }
        }
    }

    return summary;
}

function getProgramModuleSummaries( program: any, checker: any ): Map<string, ParsedModuleSummary>
{
    const cacheKey = getProgramCacheKey( program );
    let cached = programModuleSummariesCache.get( cacheKey );

    if( cached ){ return cached }

    cached = new Map();

    for( const sf of getProgramSourceFiles( program ))
    {
        if( sf.isDeclarationFile || sf.fileName.includes( 'node_modules' )){ continue }

        for( const stmt of sf.statements )
        {
            if( !isClassDeclaration( stmt )){ continue }

            const summary = parseModuleSummary( stmt, checker );

            if( summary )
            {
                cached.set( summary.name, summary );
            }
        }
    }

    programModuleSummariesCache.set( cacheKey, cached );

    return cached;
}

function isTokenExportedBySummary(
    token: string,
    modName: string,
    summaries: Map<string, ParsedModuleSummary>,
    visited = new Set<string>()
): boolean
{
    if( visited.has( modName )){ return false }
    visited.add( modName );

    const mod = summaries.get( modName );

    if( !mod ){ return false }

    if( mod.exports.has( token )){ return true }

    for( const exp of mod.exports )
    {
        if( summaries.has( exp ) && isTokenExportedBySummary( token, exp, summaries, visited ))
        {
            return true;
        }
    }

    return false;
}

function isTokenVisibleInSummary(
    token: string,
    modName: string,
    summaries: Map<string, ParsedModuleSummary>,
    visited = new Set<string>()
): boolean
{
    if( visited.has( modName )){ return false }
    visited.add( modName );

    const mod = summaries.get( modName );

    if( !mod ){ return false }

    if( mod.localTokens.has( token )){ return true }

    for( const impName of mod.imports )
    {
        if( isTokenExportedBySummary( token, impName, summaries, new Set( visited )))
        {
            return true;
        }
    }

    for( const [ gName, gMod ] of summaries )
    {
        if( gMod.global && gName !== modName && isTokenExportedBySummary( token, gName, summaries, new Set( visited )))
        {
            return true;
        }
    }

    return false;
}

function validateModuleDiGraph(
    moduleName: string,
    program: any,
    checker: any,
    diagnostics: DiagnosticReporter
): void
{
    const summaries = getProgramModuleSummaries( program, checker );
    const summary = summaries.get( moduleName );

    if( !summary || summary.hasDynamicImports ){ return }

    for( const [ expToken, expNode ] of summary.exportNodes )
    {
        const canExport = summary.localTokens.has( expToken )
            || summary.imports.has( expToken )
            || Array.from( summary.imports ).some( imp => isTokenExportedBySummary( expToken, imp, summaries ));

        if( !canExport )
        {
            diagnostics.error(
                expNode,
                DiagnosticCode.DI_VISIBILITY,
                `Module "${moduleName}" cannot export "${expToken}" because it is neither provided by "${moduleName}" nor imported.`
            );
        }
    }

    for( const { name : hostName, decl : hostDecl, refNode } of summary.hostNodes )
    {
        const ctorDeps = findConstructorDeps( hostDecl, checker ) || [];
        const propDeps = Object.values( resolvePropertyDeps( hostDecl, checker ) || {});
        const allDeps = [ ...ctorDeps, ...propDeps ];

        for( const depToken of allDeps )
        {
            if( !depToken || depToken === 'any' ){ continue }

            if( isTokenVisibleInSummary( depToken, moduleName, summaries )){ continue }

            let ownerModule: ParsedModuleSummary | undefined;

            for( const [ otherName, otherSummary ] of summaries )
            {
                if( otherName !== moduleName && otherSummary.localTokens.has( depToken ))
                {
                    ownerModule = otherSummary;
                    break;
                }
            }

            if( ownerModule )
            {
                const isImported = summary.imports.has( ownerModule.name );
                const message = isImported
                    ? `Cannot inject "${depToken}" into "${hostName}" in module "${moduleName}": "${depToken}" is declared in "${ownerModule.name}" but is not in its exports.`
                    : `Cannot inject "${depToken}" into "${hostName}" in module "${moduleName}": "${depToken}" is declared in "${ownerModule.name}", which is not imported by "${moduleName}" (and is not @Global).`;

                diagnostics.error( refNode, DiagnosticCode.DI_VISIBILITY, message );
            }
        }
    }
}

function collectModuleGraph(
    statement: any,
    sourceFile: any,
    registry: ProjectRegistry,
    program: any,
    checker: any,
    diagnostics: DiagnosticReporter
): void
{
    const decorators = getDecorators( statement );

    if( !decorators || !statement.name ){ return }

    const moduleDec = findDecoratorNamed( decorators, 'Module' );

    if( !moduleDec || !isCallExpression( moduleDec.expression )){ return }

    const moduleCall = moduleDec.expression;
    const isGlobal = hasDecoratorNamed( decorators, 'Global' );
    const moduleName = statement.name.text;
    const existingMod = registry.modules.get( moduleName );
    const isDuplicateMod = Boolean( existingMod && existingMod.path !== sourceFile.fileName );

    if( isDuplicateMod )
    {
        diagnostics.error(
            statement.name,
            DiagnosticCode.DUPLICATE_CLASS,
            `Duplicate module class name "${moduleName}" already declared in ${existingMod!.path}. Modules are keyed by class name; rename one of them.`
        );
    }

    const graph: ModuleGraphInfo = { path : sourceFile.fileName, global : isGlobal };
    const arg = moduleCall.arguments[0];

    if( arg && isObjectLiteralExpression( arg ))
    {
        for( const prop of arg.properties )
        {
            if( !isPropertyAssignment( prop ) || !isIdentifier( prop.name )){ continue }

            const key = prop.name.text;

            if(( MODULE_GRAPH_KEYS as readonly string[]).includes( key ))
            {
                ( graph as any )[key] = extractClassReferences( prop.initializer );
            }
            else if( key === 'files' )
            {
                graph.files = parseExpression( prop.initializer, sourceFile );
            }
            else if( key === 'reviver' )
            {
                graph.reviver = parseExpression( prop.initializer, sourceFile );
            }
        }
    }

    if( !isDuplicateMod )
    {
        registry.modules.set( moduleName, graph );
    }

    validateModuleDiGraph( moduleName, program, checker, diagnostics );
}

function isAsyncMethod( method: any ): boolean
{
    return !!method.modifiers?.some(( m: any ) => m.kind === SyntaxKind.AsyncKeyword );
}

/** Merge a hierarchy of `@Cors` / `@Security` configs; a non-object or empty `{}` entry resets the merge. */
function mergeConfigs( configs: any[]): any
{
    let merged: any = undefined;

    for( const config of configs )
    {
        if( config === undefined ) { continue }

        if( typeof config === 'object' && config !== null )
        {
            if( Object.keys( config ).length === 0 )
            {
                merged = {};
            }
            else
            {
                merged = ( typeof merged === 'object' && merged !== null )
                    ? mergeOptionObjects( merged, config )
                    : { ...config };
            }
        }
        else
        {
            merged = config;
        }
    }

    return merged;
}

/** Walk AST to collect all ReturnStatement nodes belonging directly to the node (excluding closures/nested functions). */
function collectReturnStatements( node: any ): any[]
{
    const returns: any[] = [];

    function visit( n: any ): void
    {
        if( isFunctionDeclaration( n )
            || isFunctionExpression( n )
            || isArrowFunction( n )
            || isClassDeclaration( n )
            || isClassExpression( n ))
        {
            return;
        }

        if( isReturnStatement( n ))
        {
            returns.push( n );
        }

        forEachChild( n, visit );
    }

    visit( node );

    return returns;
}

function unwrapTypeIfPromise( type: any, checker: any ): any
{
    if( getSymbolName( getTypeSymbol( type )) === 'Promise' )
    {
        const typeArgs = getTypeArguments( checker, type );

        if( typeArgs && typeArgs[0])
        {
            return typeArgs[0];
        }
    }

    return type;
}

function isNeverType( type: any, checker: any ): boolean
{
    const asString = typeToString( checker, type );

    return asString === 'never' || ( getTypeFlags( type ) & TypeFlags.Never ) !== 0;
}

function isResponseType( type: any, checker: any ): boolean
{
    const name = getTypeName( type );

    if( name === 'Response' || name === 'ServerResponse' || name === 'ReadableStream' || name === 'Buffer' )
    {
        return true;
    }

    const typeStr = typeToString( checker, type );

    return typeStr === 'Response'
        || typeStr === 'ServerResponse'
        || typeStr === 'ReadableStream'
        || typeStr === 'Buffer'
        || typeStr.startsWith( 'Buffer<' );
}

function stripResponseBranches( type: any, checker: any ): any | undefined
{
    if( isResponseType( type, checker ) || isNeverType( type, checker ))
    {
        return undefined;
    }

    if( !isUnionType( type ))
    {
        return type;
    }

    const types = getUnionOrIntersectionTypes( type );
    const remaining = types.filter( arm => !isResponseType( arm, checker ) && !isNeverType( arm, checker ));

    if( remaining.length === 0 )
    {
        return undefined;
    }

    if( remaining.length === 1 )
    {
        return remaining[0];
    }

    if( remaining.length === types.length )
    {
        return type;
    }

    return createSyntheticUnionType( remaining, checker );
}

function isAnyOrUnknownType( type: any ): boolean
{
    return ( getTypeFlags( type ) & ( TypeFlags.Any | TypeFlags.Unknown )) !== 0;
}

/**
 * When a method has an explicit union return type (e.g. `: Promise<object | string | null>`),
 * map a return statement's inferred expression type to the matching declared arm so that
 * an open `object` arm or declared DTO arm is used rather than raw expression type `bType`.
 */
function resolveDeclaredBranchType( bType: any, declaredUnion: any, checker: any ): any
{
    if( isVoidType( bType, checker ) || isResponseType( bType, checker ) || isNeverType( bType, checker ) || isAnyOrUnknownType( bType ))
    {
        return bType;
    }

    if( isUnionType( bType ))
    {
        const mapped = getUnionOrIntersectionTypes( bType ).map( arm => resolveDeclaredBranchType( arm, declaredUnion, checker ));

        return createSyntheticUnionType( mapped, checker );
    }

    const candidateArms = getUnionOrIntersectionTypes( declaredUnion ).filter( arm =>
        isTypeAssignableTo( checker, bType, arm ) || isTypeAssignableTo( checker, arm, bType )
    );

    if( candidateArms.length === 1 )
    {
        return candidateArms[0];
    }

    if( candidateArms.length > 1 )
    {
        return createSyntheticUnionType( candidateArms, checker );
    }

    return bType;
}

/** The declared return type with `Promise<...>` peeled off, with union synthesis for unannotated multi-branch returns. */
export function unwrapReturnType( member: any, checker: any ): { type : any, isPromise : boolean } | undefined
{
    const signature = getSignatureFromDeclaration( checker, member );

    if( !signature ){ return undefined }

    let type = getReturnTypeOfSignature( checker, signature );
    let isPromise = false;

    if( getSymbolName( getTypeSymbol( type )) === 'Promise' )
    {
        isPromise = true;
        const typeArgs = getTypeArguments( checker, type );

        if( typeArgs && typeArgs[0])
        {
            type = typeArgs[0];
        }
    }
    else if( member.modifiers?.some(( m: any ) => m.kind === SyntaxKind.AsyncKeyword ))
    {
        isPromise = true;
    }

    // Synthesize union from branch return expressions if unannotated, preventing subtype collapse (e.g. `{ foo: string } | {}` collapsing to `{}`)
    if( !member.type && member.body )
    {
        const returnStatements = collectReturnStatements( member.body );
        const branchTypes: any[] = [];

        for( const stmt of returnStatements )
        {
            const branchType = stmt.expression
                ? unwrapTypeIfPromise( getTypeAtLocation( checker, stmt.expression ), checker )
                : getUndefinedType( checker );

            if( !isNeverType( branchType, checker ) && !isResponseType( branchType, checker ))
            {
                branchTypes.push( branchType );
            }
        }

        const uniqueHashes = new Set( branchTypes.map( t => generateHash( t, checker )));

        if( uniqueHashes.size > 1 )
        {
            type = createSyntheticUnionType( branchTypes, checker );
        }
    }

    return { type, isPromise };
}

function isVoidType( type: any, checker: any ): boolean
{
    const asString = typeToString( checker, type );
    const flags = getTypeFlags( type );

    return asString === 'void' || asString === 'undefined' || ( flags & TypeFlags.Void ) !== 0 || ( flags & TypeFlags.Undefined ) !== 0;
}

/** True when a type is (structurally or by name) a valid `@Seo` return: void | SeoForward | unions thereof. */
function isSeoCompatibleReturnType( type: any, checker: any ): boolean
{
    if( isVoidType( type, checker )){ return true }

    if( isUnionType( type ))
    {
        return getUnionOrIntersectionTypes( type ).every( t => isSeoCompatibleReturnType( t, checker ));
    }

    const name = getTypeName( type );

    if( name === 'SeoForward' ){ return true }

    const method = getPropertyOfType( checker, type, 'method' );
    const pathProp = getPropertyOfType( checker, type, 'path' );

    if( !method || !pathProp ){ return false }

    const methodDecl = getSymbolDeclaration( method );
    const pathDecl = getSymbolDeclaration( pathProp );

    if( !methodDecl || !pathDecl ){ return false }

    const methodType = getTypeOfSymbolAtLocation( checker, method, methodDecl );
    const pathType = getTypeOfSymbolAtLocation( checker, pathProp, pathDecl );
    const methodStr = typeToString( checker, methodType );
    const pathStr = typeToString( checker, pathType );

    return (( getTypeFlags( methodType ) & TypeFlags.StringLike ) !== 0 || methodStr === 'string' )
        && (( getTypeFlags( pathType ) & TypeFlags.StringLike ) !== 0 || pathStr === 'string' );
}

/** How an HTTP method decorator maps onto the runtime endpoint shape. */
const METHOD_KINDS: Record<string, { httpMethod : string, meta : 'sse' | 'ws' | 'rpc' | 'event' | undefined }> = {
    Sse            : { httpMethod : 'GET', meta : 'sse' },
    Ws             : { httpMethod : 'WS', meta : 'ws' },
    MessagePattern : { httpMethod : 'RPC', meta : 'rpc' },
    EventPattern   : { httpMethod : 'RPC', meta : 'event' }
};

/**
 * Analysis pass: fills the registry with endpoints and validators for one source file, and
 * writes the static `__injections__` table onto every DI-relevant class.
 */
export function transformer( program: any, registry: ProjectRegistry, reporter?: DiagnosticReporter ) 
{
    const checker = getProgramChecker( program );
    const diagnostics = reporter ?? new DiagnosticReporter();
    // Nobody else holds this reporter, so problems have to be raised here to be seen.
    const ownsDiagnostics = reporter === undefined;

    return ( context?: any ) => 
    {
        return ( sourceFile: any ) => 
        {
            const collector = new MetadataCollector( checker, registry, diagnostics );
            const returnSerializerMap = new Map<any, string>();

            // Check for invalid decorator usages
            const checkDecorators = ( node: any ) => 
            {
                if( canHaveDecorators( node ))
                {
                    const decorators = getDecorators( node );

                    if( decorators ) 
                    {
                        for( const dec of decorators ) 
                        {
                            const expr = dec.expression;

                            if( isCallExpression( expr ) && isIdentifier( expr.expression ) && expr.expression.text === 'Inject' && expr.arguments.length === 0 ) 
                            {
                                diagnostics.error(
                                    expr,
                                    DiagnosticCode.DECORATOR_MISUSE,
                                    'Decorator "@Inject" must not be called with empty parentheses. Use "@Inject" instead of "@Inject()".'
                                );
                            }

                            const decIdent = isCallExpression( expr ) ? expr.expression : expr;

                            if( isIdentifier( decIdent ) && decIdent.text === 'Inject' && isPropertyDeclaration( node ) && isPrivateIdentifier( node.name ))
                            {
                                diagnostics.error(
                                    node.name,
                                    DiagnosticCode.DECORATOR_MISUSE,
                                    `Decorator "@Inject" cannot be applied to ECMAScript private field "${getNodeText( node.name )}". Use a standard or TypeScript "private" property instead.`
                                );
                            }

                            const reviverIdent = isCallExpression( expr ) ? expr.expression : expr;

                            if( isIdentifier( reviverIdent ) && reviverIdent.text === 'Reviver' )
                            {
                                const emptyCall = isCallExpression( expr ) && expr.arguments.length === 0;
                                const bare = isIdentifier( expr );

                                if( bare || emptyCall )
                                {
                                    diagnostics.error(
                                        expr,
                                        DiagnosticCode.DECORATOR_MISUSE,
                                        'Decorator "@Reviver" requires a reviver function or null. Use "@Reviver(fn)" or "@Reviver(null)", not "@Reviver" or "@Reviver()".'
                                    );
                                }
                            }
                        }
                    }
                }
                forEachChild( node, checkDecorators );
            };
            checkDecorators( sourceFile );

            for( const statement of sourceFile.statements ) 
            {
                if( isClassDeclaration( statement )) 
                {
                    const decorators = getDecorators( statement );
                    const controllerDec = findDecoratorNamed( decorators, 'Controller' );
                    const injectableDec = findDecoratorNamed( decorators, 'Injectable' );

                    if( injectableDec && statement.name ) 
                    {
                        const providerName = statement.name.text;
                        const scope = extractInjectableScope( injectableDec );
                        const existing = registry.providers.get( providerName );

                        if( existing && existing.path !== sourceFile.fileName )
                        {
                            diagnostics.error(
                                statement.name,
                                DiagnosticCode.DUPLICATE_CLASS,
                                `Duplicate provider class name "${providerName}" already declared in ${existing.path}. Providers are keyed by class name; rename one of them.`
                            );
                        }
                        else
                        {
                            registry.providers.set( providerName, {
                                path  : sourceFile.fileName,
                                scope : scope ?? existing?.scope
                            });
                        }
                    }

                    collectModuleGraph( statement, sourceFile, registry, program, checker, diagnostics );

                    if( controllerDec ) 
                    {
                        const controllerName = statement.name?.text || 'Anonymous';
                        const controllerOpts = extractControllerOptions( controllerDec );
                        const existingCtrl = registry.controllers.get( controllerName );

                        if( existingCtrl && existingCtrl.path !== sourceFile.fileName )
                        {
                            diagnostics.error(
                                statement.name ?? statement,
                                DiagnosticCode.DUPLICATE_CLASS,
                                `Duplicate controller class name "${controllerName}" already declared in ${existingCtrl.path}. Controllers are keyed by class name; rename one of them.`
                            );
                        }
                        else if( !existingCtrl )
                        {
                            registry.controllers.set( controllerName, {
                                path  : sourceFile.fileName,
                                scope : controllerOpts.scope
                            });
                        }
                        else if( controllerOpts.scope !== undefined )
                        {
                            existingCtrl.scope = controllerOpts.scope;
                        }

                        const prefixPath = controllerOpts.path;
                        const classPublic = hasPublicDecorator( decorators );
                        const classSeo = hasSeoDecorator( decorators );
                        const classInternal = hasInternalDecorator( decorators );
                        const classMeta = collector.collectClassMetadata( statement );

                        // Nearest declaration wins for each of these, parent first.
                        const classResponseMode = classMeta.responseModes.length > 0
                            ? classMeta.responseModes[classMeta.responseModes.length - 1]
                            : undefined;
                        const classCors = mergeConfigs( classMeta.corsConfigs );
                        const classSecurity = mergeConfigs( classMeta.securityConfigs );
                        const classFiles = mergeFileConfigs( classMeta.fileConfigs );
                        const classReviver = classMeta.revivers.length > 0
                            ? classMeta.revivers[classMeta.revivers.length - 1]
                            : undefined;

                        const type = getTypeAtLocation( checker, statement );

                        for( const symbol of getPropertiesOfType( checker, type )) 
                        {
                            const member = getSymbolDeclaration( symbol );

                            if( member && isMethodDeclaration( member )) 
                            {
                                const mDecs = getDecorators( member );
                                const httpDecs: any[] = [];

                                if( mDecs )
                                {
                                    for( const d of mDecs )
                                    {
                                        if( isCallExpression( d.expression ) && HTTP_METHOD_DECORATORS.includes( getNodeText( d.expression.expression )))
                                        {
                                            httpDecs.push( d );
                                        }
                                    }
                                }

                                if( httpDecs.length === 0 ){ continue }

                                const methodPublic = hasPublicDecorator( mDecs );
                                const methodSeo = hasSeoDecorator( mDecs );
                                const methodInternal = hasInternalDecorator( mDecs );
                                const isSeo = methodSeo || classSeo;
                                const isInternal = methodInternal || classInternal;

                                if( isSeo && isInternal )
                                {
                                    diagnostics.error(
                                        member,
                                        DiagnosticCode.DECORATOR_MISUSE,
                                        `Method "${getNodeText( member.name )}" cannot be both @Seo and @Internal`
                                    );
                                }

                                const methodCors = extractCorsConfig( mDecs, sourceFile );
                                const activeCors = mergeConfigs([ classCors, methodCors ]);

                                const methodSecurity = extractSecurityConfig( mDecs, sourceFile );
                                const activeSecurity = mergeConfigs([ classSecurity, methodSecurity ]);

                                const methodFiles = extractFileConfig( mDecs, sourceFile );
                                const activeFiles = mergeFileConfigs([ classFiles, methodFiles ]);

                                const methodReviver = extractReviver( mDecs, sourceFile );
                                const activeReviver = methodReviver !== undefined ? methodReviver : classReviver;

                                const methodResponseMode = extractResponseMode( mDecs );
                                const activeResponseMode = methodResponseMode !== undefined ? methodResponseMode : classResponseMode;

                                // Same merge rules as class-over-base, one level down.
                                const activeGuards = ( methodPublic || classPublic )
                                    ? []
                                    : applyDirectives( classMeta.guards, collector.guardDirectives( mDecs ), guardName );
                                const activeInterceptors = applyDirectives( classMeta.interceptors, collector.interceptorDirectives( mDecs ), byName );
                                const activeMiddlewares = applyDirectives( classMeta.middlewares, collector.middlewareDirectives( mDecs ), byName );
                                const returned = unwrapReturnType( member, checker );

                                if( isSeo && returned && !isSeoCompatibleReturnType( returned.type, checker ))
                                {
                                    const returnTypeStr = typeToString( checker, returned.type );
                                    diagnostics.error(
                                        member,
                                        DiagnosticCode.INVALID_SIGNATURE,
                                        `Method "${getNodeText( member.name )}" decorated with @Seo must return SeoForward | void`
                                        + `${returned.isPromise ? ' (or Promise of that)' : ''}. Found: `
                                        + `${returned.isPromise ? 'Promise<' + returnTypeStr + '>' : returnTypeStr}`
                                    );
                                }

                                for( const httpDec of httpDecs )
                                {
                                    const httpCall = httpDec.expression as any;
                                    const method = getNodeText( httpCall.expression );
                                    const pathArg = httpCall.arguments[0];
                                    const routePath = pathArg && ( isStringLiteral( pathArg ) || isNoSubstitutionTemplateLiteral( pathArg ))
                                        ? pathArg.text
                                        : '';

                                    const kind = METHOD_KINDS[method];
                                    const httpMethod = kind ? kind.httpMethod : method.toUpperCase();
                                    const isSse = kind?.meta === 'sse';
                                    const isWs = kind?.meta === 'ws';
                                    const isRpc = kind?.meta === 'rpc' || kind?.meta === 'event';
                                    const isEvent = kind?.meta === 'event';
                                    const fullPath = isRpc
                                        ? ( prefixPath + routePath )
                                        : normalizeRoutePath( prefixPath, routePath );

                                    const paramsMetadata = collector.resolveParamsMetadata( member.parameters, isWs );

                                    if( method === 'Head' ) 
                                    {
                                        if( returned && !isVoidType( returned.type, checker )) 
                                        {
                                            const returnTypeStr = typeToString( checker, returned.type );
                                            diagnostics.error(
                                                member,
                                                DiagnosticCode.INVALID_SIGNATURE,
                                                `Method "${getNodeText( member.name )}" decorated with @Head must return void or Promise<void>. Found: ${returned.isPromise ? 'Promise<' + returnTypeStr + '>' : returnTypeStr}`
                                            );
                                        }
                                    }

                                    let wsOptions: any = undefined;

                                    if( isWs && httpCall.arguments.length > 1 ) 
                                    {
                                        wsOptions = parseExpression( httpCall.arguments[1], sourceFile );
                                    }

                                    let returnTypeValidatorHash = '';
                                    let returnTypeSerializerHash = '';
                                    const branchSerializers: string[] = [];

                                    if( returned && !isSeo ) 
                                    {
                                        const returnType = returned.type;
                                        const isVoid = isVoidType( returnType, checker );
                                        const isResponse = isResponseType( returnType, checker );
                                        const isNever = isNeverType( returnType, checker );

                                        if( !isVoid && !isResponse && !isNever && !isWs )
                                        {
                                            const typeForValidator: any | undefined = isSse
                                                ? unwrapSsePayloadType( returnType, checker )
                                                : stripResponseBranches( returnType, checker );

                                            if( typeForValidator && !isVoidType( typeForValidator, checker ))
                                            {
                                                const mode = ( activeResponseMode || 'strip' ) as ValidationMode;
                                                const typeHash = generateHash( typeForValidator, checker );

                                                if( !registry.validators.has( typeHash ))
                                                {
                                                    buildValidator( typeForValidator, checker, registry.validators );
                                                }
                                                returnTypeValidatorHash = typeHash;

                                                const serKey = `${typeHash}_${mode}_json`;

                                                if( !registry.serializers.has( serKey ))
                                                {
                                                    buildSerializer( typeForValidator, checker, registry.serializers, typeHash, { mode, format : 'json' });
                                                }
                                                returnTypeSerializerHash = serKey;

                                                if( member.body && !isSse && isUnionType( returned.type ))
                                                {
                                                    const returnStmts = collectReturnStatements( member.body );

                                                    for( const returnStmt of returnStmts )
                                                    {
                                                        if( returnStmt.expression )
                                                        {
                                                            const rawBType = unwrapTypeIfPromise( getTypeAtLocation( checker, returnStmt.expression ), checker );
                                                            const resolvedBType = member.type
                                                                ? resolveDeclaredBranchType( rawBType, returned.type, checker )
                                                                : rawBType;
                                                            const bType = stripResponseBranches( resolvedBType, checker );

                                                            if( bType && !isVoidType( bType, checker ) && !isResponseType( bType, checker ) && !isNeverType( bType, checker ) && !isAnyOrUnknownType( bType ))
                                                            {
                                                                const bHash = generateHash( bType, checker );

                                                                if( !registry.validators.has( bHash ))
                                                                {
                                                                    buildValidator( bType, checker, registry.validators );
                                                                }

                                                                const bSerKey = `${bHash}_${mode}_json`;

                                                                if( !registry.serializers.has( bSerKey ))
                                                                {
                                                                    buildSerializer( bType, checker, registry.serializers, bHash, { mode, format : 'json' });
                                                                }

                                                                branchSerializers.push( bSerKey );
                                                                returnSerializerMap.set( returnStmt, bSerKey );
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    const endpoint: any = {
                                        controller   : controllerName,
                                        methodName   : getNodeText( member.name ),
                                        httpMethod,
                                        path         : fullPath,
                                        params       : paramsMetadata,
                                        guards       : activeGuards,
                                        interceptors : activeInterceptors,
                                        middlewares  : activeMiddlewares,
                                        meta         : {}
                                    };

                                    if( activeResponseMode !== undefined ) 
                                    {
                                        endpoint.returnTypeMode = activeResponseMode;
                                    }

                                    if( returnTypeValidatorHash ) 
                                    {
                                        endpoint.returnTypeValidator = returnTypeValidatorHash;
                                    }

                                    if( returnTypeSerializerHash ) 
                                    {
                                        endpoint.returnTypeSerializer = returnTypeSerializerHash;
                                    }

                                    if( branchSerializers.length > 0 )
                                    {
                                        endpoint.branchSerializers = branchSerializers;
                                    }

                                    if( isSse ) 
                                    {
                                        endpoint.meta.sse = true;
                                    }

                                    if( isWs ) 
                                    {
                                        endpoint.meta.ws = true;

                                        if( wsOptions !== undefined ) 
                                        {
                                            endpoint.meta.wsOptions = wsOptions;
                                        }
                                    }

                                    if( isRpc ) 
                                    {
                                        endpoint.meta.rpc = true;

                                        if( isEvent ) 
                                        {
                                            endpoint.meta.event = true;
                                        }
                                    }

                                    if( activeCors !== undefined ) 
                                    {
                                        endpoint.cors = activeCors;
                                    }

                                    if( activeSecurity !== undefined ) 
                                    {
                                        endpoint.security = activeSecurity;
                                    }

                                    if( activeFiles !== undefined )
                                    {
                                        endpoint.files = activeFiles;
                                    }

                                    if( activeReviver !== undefined )
                                    {
                                        endpoint.reviver = activeReviver;
                                    }

                                    if( isSeo )
                                    {
                                        endpoint.seo = true;
                                    }

                                    if( isInternal )
                                    {
                                        endpoint.internal = true;
                                    }

                                    registry.endpoints.push( endpoint );
                                }
                            }
                        }
                    }

                    const possibleGuardName = statement.name?.text;
                    const useMethod = statement.members.find(( m: any ) => isMethodDeclaration( m ) && getNodeText( m.name ) === 'use' ) as any;
                    const isMiddlewareImpl = classImplementsInterface( statement, 'Middleware' );
                    const isInterceptorImpl = classImplementsInterface( statement, 'Interceptor' );
                    const isGuardImpl = isStandaloneGuardClass( statement );

                    if( possibleGuardName && useMethod && ( isGuardImpl || ( !isMiddlewareImpl && !isInterceptorImpl )))
                    {
                        const params = collector.resolveParamsMetadata( useMethod.parameters );
                        const prev = registry.guards.get( possibleGuardName );

                        if( prev || params.length > 0 || isGuardImpl )
                        {
                            registry.guards.set( possibleGuardName, {
                                path    : sourceFile.fileName,
                                params  : params.length > 0 ? params : ( prev?.params || []),
                                isAsync : isAsyncMethod( useMethod )
                            });
                        }
                    }

                    if( possibleGuardName && isInterceptorImpl && !registry.interceptors.has( possibleGuardName ))
                    {
                        registry.interceptors.set( possibleGuardName, {
                            path : sourceFile.fileName
                        });
                    }

                    if( possibleGuardName && isMiddlewareImpl && !registry.providers.has( possibleGuardName ))
                    {
                        registry.providers.set( possibleGuardName, {
                            path : sourceFile.fileName
                        });
                    }
                }
            }

            if( ownsDiagnostics ) { diagnostics.throwIfErrors() }

            const shouldRewrite = ( context && typeof context.factory !== 'undefined' ) || ( isTs7 && context === undefined );

            if( shouldRewrite ) 
            {
                const visit = ( node: any ): any => 
                {
                    if( isReturnStatement( node ))
                    {
                        if( returnSerializerMap.has( node ))
                        {
                            const serKey = returnSerializerMap.get( node )!;

                            if( node.expression )
                            {
                                const wrappedExpr = factory.createCallExpression(
                                    factory.createIdentifier( '__withSer' ),
                                    undefined,
                                    [
                                        visitNode( node.expression, visit ),
                                        factory.createIdentifier( `__ser_${serKey}` )
                                    ]
                                );

                                return factory.updateReturnStatement( node, wrappedExpr );
                            }
                        }
                    }

                    if( isClassDeclaration( node )) 
                    {
                        const className = node.name?.text || 'Anonymous';
                        const isController = registry.controllers.has( className );
                        const isProvider = registry.providers.has( className );
                        const isModule = registry.modules.has( className );
                        const isGuard = registry.guards.has( className );
                        const isInterceptor = registry.interceptors.has( className );

                        const updatedMembers = node.members.map(( member: any ) => visitNode( member, visit ));

                        if( isController || isProvider || isModule || isGuard || isInterceptor || isRelevantSourceClass( node )) 
                        {
                            const constructorDeps = findConstructorDeps( node, checker ) || [];
                            const propertyDeps = resolvePropertyDeps( node, checker ) || {};

                            const injectionsObj = factory.createObjectLiteralExpression([
                                factory.createPropertyAssignment(
                                    'constructorDeps',
                                    factory.createArrayLiteralExpression(
                                        constructorDeps.map( dep => factory.createStringLiteral( dep ))
                                    )
                                ),
                                factory.createPropertyAssignment(
                                    'propertyDeps',
                                    factory.createObjectLiteralExpression(
                                        Object.entries( propertyDeps ).map(([propName, depToken]) =>
                                            factory.createPropertyAssignment(
                                                /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test( propName )
                                                    ? factory.createIdentifier( propName )
                                                    : factory.createStringLiteral( propName ),
                                                factory.createStringLiteral( depToken )
                                            )
                                        ),
                                        true
                                    )
                                )
                            ], true );

                            const injectionsProperty = factory.createPropertyDeclaration(
                                [
                                    factory.createModifier( SyntaxKind.StaticKeyword )
                                ],
                                factory.createIdentifier( '__injections__' ),
                                undefined,
                                undefined,
                                injectionsObj
                            );

                            return factory.updateClassDeclaration(
                                node,
                                node.modifiers,
                                node.name,
                                node.typeParameters,
                                node.heritageClauses,
                                factory.createNodeArray([ injectionsProperty, ...updatedMembers ])
                            );
                        }

                        return factory.updateClassDeclaration(
                            node,
                            node.modifiers,
                            node.name,
                            node.typeParameters,
                            node.heritageClauses,
                            factory.createNodeArray( updatedMembers )
                        );
                    }

                    return visitEachChild( node, visit, context );
                };

                return visitNode( sourceFile, visit );
            }

            return sourceFile;
        };
    };
}
