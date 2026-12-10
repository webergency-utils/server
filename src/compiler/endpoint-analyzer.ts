import ts from 'typescript';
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

function extractClassReferences( expr: ts.Expression ): ts.Expression[]
{
    if( !ts.isArrayLiteralExpression( expr )){ return [] }

    return expr.elements.filter( el => !ts.isOmittedExpression( el )) as ts.Expression[];
}

function extractScopeValue( expr: ts.Expression ): number | undefined
{
    if( ts.isPropertyAccessExpression( expr ))
    {
        const member = expr.name.text;

        if( member === 'SINGLETON' ){ return 0 }

        if( member === 'TRANSIENT' ){ return 1 }

        if( member === 'REQUEST' ){ return 2 }
    }

    if( ts.isNumericLiteral( expr ))
    {
        return Number( expr.text );
    }

    return undefined;
}

function extractInjectableScope( injectableDec: ts.Decorator ): number | undefined
{
    if( !ts.isCallExpression( injectableDec.expression )){ return undefined }

    const arg = injectableDec.expression.arguments[0];

    if( !arg || !ts.isObjectLiteralExpression( arg )){ return undefined }

    for( const prop of arg.properties )
    {
        if( !ts.isPropertyAssignment( prop )){ continue }

        const name = ts.isIdentifier( prop.name ) ? prop.name.text : '';

        if( name !== 'scope' ){ continue }

        const scope = extractScopeValue( prop.initializer );

        if( scope !== undefined ){ return scope }
    }

    return undefined;
}

function extractControllerOptions( controllerDec: ts.Decorator ): { path : string, scope? : number }
{
    if( !ts.isCallExpression( controllerDec.expression ) || controllerDec.expression.arguments.length === 0 )
    {
        return { path : '' };
    }

    const arg = controllerDec.expression.arguments[0];

    if( ts.isStringLiteral( arg ) || ts.isNoSubstitutionTemplateLiteral( arg ))
    {
        return { path : arg.text };
    }

    if( ts.isObjectLiteralExpression( arg ))
    {
        let prefixPath = '';
        let scope: number | undefined;

        for( const prop of arg.properties )
        {
            if( !ts.isPropertyAssignment( prop )){ continue }

            const propName = ts.isIdentifier( prop.name ) || ts.isStringLiteral( prop.name ) ? prop.name.text : '';

            if( propName === 'path' && ( ts.isStringLiteral( prop.initializer ) || ts.isNoSubstitutionTemplateLiteral( prop.initializer )))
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
    exportNodes       : Map<string, ts.Expression>
    hostNodes         : Array<{ name : string, decl : ts.ClassDeclaration, refNode : ts.Expression }>
}

const programModuleSummariesCache = new WeakMap<ts.Program, Map<string, ParsedModuleSummary>>();

function extractProviderTokenName( expr: ts.Expression ): string | null
{
    if( ts.isIdentifier( expr )){ return expr.text }

    if( ts.isStringLiteral( expr )){ return expr.text }

    if( ts.isObjectLiteralExpression( expr ))
    {
        for( const prop of expr.properties )
        {
            if( ts.isPropertyAssignment( prop ) && ts.isIdentifier( prop.name ) && prop.name.text === 'token' )
            {
                if( ts.isStringLiteral( prop.initializer ) || ts.isIdentifier( prop.initializer ))
                {
                    return prop.initializer.text;
                }
            }
        }
    }

    return null;
}

function resolveClassDeclarationFromExpr( expr: ts.Expression, checker: ts.TypeChecker ): ts.ClassDeclaration | null
{
    const targetExpr = ts.isObjectLiteralExpression( expr )
        ? ( expr.properties.find(
            ( p ): p is ts.PropertyAssignment => ts.isPropertyAssignment( p ) && ts.isIdentifier( p.name ) && p.name.text === 'class'
        )?.initializer ?? expr )
        : expr;

    const sym = checker.getSymbolAtLocation( targetExpr );
    const resolvedSym = sym && ( sym.flags & ts.SymbolFlags.Alias )
        ? checker.getAliasedSymbol( sym )
        : sym;
    const decl = resolvedSym?.valueDeclaration || resolvedSym?.declarations?.[0];

    if( decl && ts.isClassDeclaration( decl ))
    {
        return decl;
    }

    const type = checker.getTypeAtLocation( targetExpr );
    const typeDecl = type.symbol?.valueDeclaration || type.symbol?.declarations?.[0];

    return ( typeDecl && ts.isClassDeclaration( typeDecl )) ? typeDecl : null;
}

function parseModuleSummary( stmt: ts.ClassDeclaration, checker: ts.TypeChecker ): ParsedModuleSummary | undefined
{
    if( !stmt.name ){ return undefined }

    const decorators = ts.getDecorators( stmt );
    const moduleDec = findDecoratorNamed( decorators, 'Module' );

    if( !moduleDec || !ts.isCallExpression( moduleDec.expression )){ return undefined }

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

    if( !arg || !ts.isObjectLiteralExpression( arg )){ return summary }

    for( const prop of arg.properties )
    {
        if( !ts.isPropertyAssignment( prop ) || !ts.isIdentifier( prop.name )){ continue }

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
                if( ts.isIdentifier( el ))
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

function getProgramModuleSummaries( program: ts.Program, checker: ts.TypeChecker ): Map<string, ParsedModuleSummary>
{
    let cached = programModuleSummariesCache.get( program );

    if( cached ){ return cached }

    cached = new Map();

    for( const sf of program.getSourceFiles())
    {
        if( sf.isDeclarationFile || sf.fileName.includes( 'node_modules' )){ continue }

        for( const stmt of sf.statements )
        {
            if( !ts.isClassDeclaration( stmt )){ continue }

            const summary = parseModuleSummary( stmt, checker );

            if( summary )
            {
                cached.set( summary.name, summary );
            }
        }
    }

    programModuleSummariesCache.set( program, cached );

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
    program: ts.Program,
    checker: ts.TypeChecker,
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
    statement: ts.ClassDeclaration,
    sourceFile: ts.SourceFile,
    registry: ProjectRegistry,
    program: ts.Program,
    checker: ts.TypeChecker,
    diagnostics: DiagnosticReporter
): void
{
    const decorators = ts.getDecorators( statement );

    if( !decorators || !statement.name ){ return }

    const moduleDec = findDecoratorNamed( decorators, 'Module' );

    if( !moduleDec || !ts.isCallExpression( moduleDec.expression )){ return }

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

    if( arg && ts.isObjectLiteralExpression( arg ))
    {
        for( const prop of arg.properties )
        {
            if( !ts.isPropertyAssignment( prop ) || !ts.isIdentifier( prop.name )){ continue }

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

function isAsyncMethod( method: ts.MethodDeclaration ): boolean
{
    return !!method.modifiers?.some( m => m.kind === ts.SyntaxKind.AsyncKeyword );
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
function collectReturnStatements( node: ts.Node ): ts.ReturnStatement[]
{
    const returns: ts.ReturnStatement[] = [];

    function visit( n: ts.Node ): void
    {
        if( ts.isFunctionDeclaration( n )
            || ts.isFunctionExpression( n )
            || ts.isArrowFunction( n )
            || ts.isClassDeclaration( n )
            || ts.isClassExpression( n ))
        {
            return;
        }

        if( ts.isReturnStatement( n ))
        {
            returns.push( n );
        }

        ts.forEachChild( n, visit );
    }

    visit( node );

    return returns;
}

function unwrapTypeIfPromise( type: ts.Type, checker: ts.TypeChecker ): ts.Type
{
    if( type.symbol?.name === 'Promise' )
    {
        const typeArgs = checker.getTypeArguments( type as ts.TypeReference ) || ( type as ts.TypeReference ).typeArguments;

        if( typeArgs && typeArgs[0])
        {
            return typeArgs[0];
        }
    }

    return type;
}

function isNeverType( type: ts.Type, checker: ts.TypeChecker ): boolean
{
    const asString = checker.typeToString( type );

    return asString === 'never' || ( type.flags & ts.TypeFlags.Never ) !== 0;
}

function isResponseType( type: ts.Type, checker: ts.TypeChecker ): boolean
{
    const name = type.aliasSymbol?.escapedName?.toString() || type.symbol?.name;

    if( name === 'Response' || name === 'ServerResponse' || name === 'ReadableStream' || name === 'Buffer' )
    {
        return true;
    }

    const typeStr = checker.typeToString( type );

    return typeStr === 'Response'
        || typeStr === 'ServerResponse'
        || typeStr === 'ReadableStream'
        || typeStr === 'Buffer'
        || typeStr.startsWith( 'Buffer<' );
}

function stripResponseBranches( type: ts.Type, checker: ts.TypeChecker ): ts.Type | undefined
{
    if( isResponseType( type, checker ) || isNeverType( type, checker ))
    {
        return undefined;
    }

    if( !type.isUnion())
    {
        return type;
    }

    const remaining = type.types.filter( arm => !isResponseType( arm, checker ) && !isNeverType( arm, checker ));

    if( remaining.length === 0 )
    {
        return undefined;
    }

    if( remaining.length === 1 )
    {
        return remaining[0];
    }

    if( remaining.length === type.types.length )
    {
        return type;
    }

    return ( checker as any ).getUnionType ? ( checker as any ).getUnionType( remaining ) : type;
}

function isAnyOrUnknownType( type: ts.Type ): boolean
{
    return ( type.flags & ( ts.TypeFlags.Any | ts.TypeFlags.Unknown )) !== 0;
}

/**
 * When a method has an explicit union return type (e.g. `: Promise<object | string | null>`),
 * map a return statement's inferred expression type to the matching declared arm so that
 * an open `object` arm or declared DTO arm is used rather than raw expression type `bType`.
 */
function resolveDeclaredBranchType( bType: ts.Type, declaredUnion: ts.UnionType, checker: ts.TypeChecker ): ts.Type
{
    if( isVoidType( bType, checker ) || isResponseType( bType, checker ) || isNeverType( bType, checker ) || isAnyOrUnknownType( bType ))
    {
        return bType;
    }

    if( bType.isUnion())
    {
        const mapped = bType.types.map( arm => resolveDeclaredBranchType( arm, declaredUnion, checker ));

        return ( checker as any ).getUnionType ? ( checker as any ).getUnionType( mapped ) : bType;
    }

    const candidateArms = declaredUnion.types.filter( arm =>
        checker.isTypeAssignableTo( bType, arm ) || checker.isTypeAssignableTo( arm, bType )
    );

    if( candidateArms.length === 1 )
    {
        return candidateArms[0];
    }

    if( candidateArms.length > 1 && ( checker as any ).getUnionType )
    {
        return ( checker as any ).getUnionType( candidateArms );
    }

    return bType;
}

/** The declared return type with `Promise<...>` peeled off, with union synthesis for unannotated multi-branch returns. */
export function unwrapReturnType( member: ts.MethodDeclaration, checker: ts.TypeChecker ): { type : ts.Type, isPromise : boolean } | undefined
{
    const signature = checker.getSignatureFromDeclaration( member );

    if( !signature ){ return undefined }

    let type = checker.getReturnTypeOfSignature( signature );
    let isPromise = false;

    if( type.symbol?.name === 'Promise' )
    {
        isPromise = true;
        const typeArgs = checker.getTypeArguments( type as ts.TypeReference ) || ( type as ts.TypeReference ).typeArguments;

        if( typeArgs && typeArgs[0])
        {
            type = typeArgs[0];
        }
    }
    else if( member.modifiers?.some( m => m.kind === ts.SyntaxKind.AsyncKeyword ))
    {
        isPromise = true;
    }

    // Synthesize union from branch return expressions if unannotated, preventing subtype collapse (e.g. `{ foo: string } | {}` collapsing to `{}`)
    if( !member.type && member.body )
    {
        const returnStatements = collectReturnStatements( member.body );
        const branchTypes: ts.Type[] = [];

        for( const stmt of returnStatements )
        {
            const branchType = stmt.expression
                ? unwrapTypeIfPromise( checker.getTypeAtLocation( stmt.expression ), checker )
                : (( checker as any ).getUndefinedType ? ( checker as any ).getUndefinedType() : checker.getVoidType());

            if( !isNeverType( branchType, checker ) && !isResponseType( branchType, checker ))
            {
                branchTypes.push( branchType );
            }
        }

        const uniqueHashes = new Set( branchTypes.map( t => generateHash( t, checker )));

        if( uniqueHashes.size > 1 )
        {
            type = ( checker as any ).getUnionType( branchTypes );
        }
    }

    return { type, isPromise };
}

function isVoidType( type: ts.Type, checker: ts.TypeChecker ): boolean
{
    const asString = checker.typeToString( type );

    return asString === 'void' || asString === 'undefined' || ( type.flags & ts.TypeFlags.Void ) !== 0 || ( type.flags & ts.TypeFlags.Undefined ) !== 0;
}

/** True when a type is (structurally or by name) a valid `@Seo` return: void | SeoForward | unions thereof. */
function isSeoCompatibleReturnType( type: ts.Type, checker: ts.TypeChecker ): boolean
{
    if( isVoidType( type, checker )){ return true }

    if( type.isUnion())
    {
        return type.types.every( t => isSeoCompatibleReturnType( t, checker ));
    }

    const name = type.aliasSymbol?.escapedName?.toString() || type.symbol?.name;

    if( name === 'SeoForward' ){ return true }

    const method = checker.getPropertyOfType( type, 'method' );
    const pathProp = checker.getPropertyOfType( type, 'path' );

    if( !method || !pathProp ){ return false }

    const methodDecl = method.valueDeclaration || method.declarations?.[0];
    const pathDecl = pathProp.valueDeclaration || pathProp.declarations?.[0];

    if( !methodDecl || !pathDecl ){ return false }

    const methodType = checker.getTypeOfSymbolAtLocation( method, methodDecl );
    const pathType = checker.getTypeOfSymbolAtLocation( pathProp, pathDecl );
    const methodStr = checker.typeToString( methodType );
    const pathStr = checker.typeToString( pathType );

    return (( methodType.flags & ts.TypeFlags.StringLike ) !== 0 || methodStr === 'string' )
        && (( pathType.flags & ts.TypeFlags.StringLike ) !== 0 || pathStr === 'string' );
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
export function transformer( program: ts.Program, registry: ProjectRegistry, reporter?: DiagnosticReporter ) 
{
    const checker = program.getTypeChecker();
    const diagnostics = reporter ?? new DiagnosticReporter();
    // Nobody else holds this reporter, so problems have to be raised here to be seen.
    const ownsDiagnostics = reporter === undefined;

    return ( context: ts.TransformationContext ) => 
    {
        return ( sourceFile: ts.SourceFile ) => 
        {
            const collector = new MetadataCollector( checker, registry, diagnostics );
            const returnSerializerMap = new Map<ts.ReturnStatement, string>();

            // Check for invalid decorator usages
            const checkDecorators = ( node: ts.Node ) => 
            {
                if( ts.canHaveDecorators( node ))
                {
                    const decorators = ts.getDecorators( node );

                    if( decorators ) 
                    {
                        for( const dec of decorators ) 
                        {
                            const expr = dec.expression;

                            if( ts.isCallExpression( expr ) && ts.isIdentifier( expr.expression ) && expr.expression.text === 'Inject' && expr.arguments.length === 0 ) 
                            {
                                diagnostics.error(
                                    expr,
                                    DiagnosticCode.DECORATOR_MISUSE,
                                    'Decorator "@Inject" must not be called with empty parentheses. Use "@Inject" instead of "@Inject()".'
                                );
                            }

                            const decIdent = ts.isCallExpression( expr ) ? expr.expression : expr;

                            if( ts.isIdentifier( decIdent ) && decIdent.text === 'Inject' && ts.isPropertyDeclaration( node ) && ts.isPrivateIdentifier( node.name ))
                            {
                                diagnostics.error(
                                    node.name,
                                    DiagnosticCode.DECORATOR_MISUSE,
                                    `Decorator "@Inject" cannot be applied to ECMAScript private field "${node.name.getText()}". Use a standard or TypeScript "private" property instead.`
                                );
                            }

                            const reviverIdent = ts.isCallExpression( expr ) ? expr.expression : expr;

                            if( ts.isIdentifier( reviverIdent ) && reviverIdent.text === 'Reviver' )
                            {
                                const emptyCall = ts.isCallExpression( expr ) && expr.arguments.length === 0;
                                const bare = ts.isIdentifier( expr );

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
                ts.forEachChild( node, checkDecorators );
            };
            checkDecorators( sourceFile );

            for( const statement of sourceFile.statements ) 
            {
                if( ts.isClassDeclaration( statement )) 
                {
                    const decorators = ts.getDecorators( statement );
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
                                path       : sourceFile.fileName,
                                injections : new Map(),
                                scope      : controllerOpts.scope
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

                        // Scan for property injections AFTER decorators have registered their classes
                        collector.scanInjections( statement, controllerName );

                        const type = checker.getTypeAtLocation( statement );

                        for( const symbol of type.getProperties()) 
                        {
                            const member = symbol.valueDeclaration || symbol.declarations?.[0];

                            if( member && ts.isMethodDeclaration( member )) 
                            {
                                const mDecs = ts.getDecorators( member );
                                const httpDecs: ts.Decorator[] = [];

                                if( mDecs )
                                {
                                    for( const d of mDecs )
                                    {
                                        if( ts.isCallExpression( d.expression ) && HTTP_METHOD_DECORATORS.includes( d.expression.expression.getText()))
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
                                        `Method "${member.name.getText()}" cannot be both @Seo and @Internal`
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
                                    const returnTypeStr = checker.typeToString( returned.type );
                                    diagnostics.error(
                                        member,
                                        DiagnosticCode.INVALID_SIGNATURE,
                                        `Method "${member.name.getText()}" decorated with @Seo must return SeoForward | void`
                                        + `${returned.isPromise ? ' (or Promise of that)' : ''}. Found: `
                                        + `${returned.isPromise ? 'Promise<' + returnTypeStr + '>' : returnTypeStr}`
                                    );
                                }

                                for( const httpDec of httpDecs )
                                {
                                    const httpCall = httpDec.expression as ts.CallExpression;
                                    const method = httpCall.expression.getText();
                                    const pathArg = httpCall.arguments[0];
                                    const routePath = pathArg && ( ts.isStringLiteral( pathArg ) || ts.isNoSubstitutionTemplateLiteral( pathArg ))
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
                                            const returnTypeStr = checker.typeToString( returned.type );
                                            diagnostics.error(
                                                member,
                                                DiagnosticCode.INVALID_SIGNATURE,
                                                `Method "${member.name.getText()}" decorated with @Head must return void or Promise<void>. Found: ${returned.isPromise ? 'Promise<' + returnTypeStr + '>' : returnTypeStr}`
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
                                            const typeForValidator: ts.Type | undefined = isSse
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

                                                if( member.body && !isSse && returned.type.isUnion())
                                                {
                                                    const returnStmts = collectReturnStatements( member.body );

                                                    for( const returnStmt of returnStmts )
                                                    {
                                                        if( returnStmt.expression )
                                                        {
                                                            const rawBType = unwrapTypeIfPromise( checker.getTypeAtLocation( returnStmt.expression ), checker );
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
                                        methodName   : member.name.getText(),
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
                    const useMethod = statement.members.find( m => ts.isMethodDeclaration( m ) && m.name.getText() === 'use' ) as ts.MethodDeclaration | undefined;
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

            if( context && typeof context.factory !== 'undefined' ) 
            {
                const visit = ( node: ts.Node ): ts.Node => 
                {
                    if( ts.isReturnStatement( node ))
                    {
                        if( returnSerializerMap.has( node ))
                        {
                            const serKey = returnSerializerMap.get( node )!;

                            if( node.expression )
                            {
                                const wrappedExpr = ts.factory.createCallExpression(
                                    ts.factory.createIdentifier( '__withSer' ),
                                    undefined,
                                    [
                                        ts.visitNode( node.expression, visit ) as ts.Expression,
                                        ts.factory.createIdentifier( `__ser_${serKey}` )
                                    ]
                                );

                                return ts.factory.updateReturnStatement( node, wrappedExpr );
                            }
                        }
                    }

                    if( ts.isClassDeclaration( node )) 
                    {
                        const className = node.name?.text || 'Anonymous';
                        const isController = registry.controllers.has( className );
                        const isProvider = registry.providers.has( className );
                        const isModule = registry.modules.has( className );
                        const isGuard = registry.guards.has( className );
                        const isInterceptor = registry.interceptors.has( className );

                        const updatedMembers = node.members.map( member => ts.visitNode( member, visit ) as ts.ClassElement );

                        if( isController || isProvider || isModule || isGuard || isInterceptor || isRelevantSourceClass( node )) 
                        {
                            const constructorDeps = findConstructorDeps( node, checker ) || [];
                            const propertyDeps = resolvePropertyDeps( node, checker ) || {};

                            const injectionsObj = ts.factory.createObjectLiteralExpression([
                                ts.factory.createPropertyAssignment(
                                    'constructorDeps',
                                    ts.factory.createArrayLiteralExpression(
                                        constructorDeps.map( dep => ts.factory.createStringLiteral( dep ))
                                    )
                                ),
                                ts.factory.createPropertyAssignment(
                                    'propertyDeps',
                                    ts.factory.createObjectLiteralExpression(
                                        Object.entries( propertyDeps ).map(([propName, depToken]) =>
                                            ts.factory.createPropertyAssignment(
                                                /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test( propName )
                                                    ? ts.factory.createIdentifier( propName )
                                                    : ts.factory.createStringLiteral( propName ),
                                                ts.factory.createStringLiteral( depToken )
                                            )
                                        ),
                                        true
                                    )
                                )
                            ], true );

                            const injectionsProperty = ts.factory.createPropertyDeclaration(
                                [
                                    ts.factory.createModifier( ts.SyntaxKind.StaticKeyword )
                                ],
                                ts.factory.createIdentifier( '__injections__' ),
                                undefined,
                                undefined,
                                injectionsObj
                            );

                            return ts.factory.updateClassDeclaration(
                                node,
                                node.modifiers,
                                node.name,
                                node.typeParameters,
                                node.heritageClauses,
                                ts.factory.createNodeArray([ injectionsProperty, ...updatedMembers ])
                            );
                        }

                        return ts.factory.updateClassDeclaration(
                            node,
                            node.modifiers,
                            node.name,
                            node.typeParameters,
                            node.heritageClauses,
                            ts.factory.createNodeArray( updatedMembers )
                        );
                    }

                    return ts.visitEachChild( node, visit, context );
                };

                return ts.visitNode( sourceFile, visit ) as ts.SourceFile;
            }

            return sourceFile;
        };
    };
}
