import {
    NodeFlags,
    SyntaxKind,
    factory,
    forEachChild,
    isClassDeclaration,
    isFunctionDeclaration,
    isIdentifier,
    isImportDeclaration,
    isInterfaceDeclaration,
    isNamedImports,
    isNamespaceImport,
    isOmittedExpression,
    isTypeAliasDeclaration,
    isVariableStatement
} from '@webergency-utils/typechecker/ts-compat';
import { createRuntimeImportRewriter, isCommonJsEmit } from '@webergency-utils/typechecker/transformer';
import { getProgramCacheKey, getProgramChecker } from './compat.js';
import { ProjectRegistry, createRegistry } from './registry.js';
import { transformer } from './endpoint-analyzer.js';
import { isRelevantSourceClass } from './decorator-config.js';
import { objectToExpression } from './object-to-expression.js';
import { detachGeneratedExpression } from './detach-generated.js';
import { DiagnosticReporter, DiagnosticSink } from './diagnostics.js';

const symbolAssign = ( className: string, symbolKey: string, value: any ): any =>
    factory.createExpressionStatement(
        factory.createBinaryExpression(
            factory.createElementAccessExpression(
                factory.createIdentifier( className ),
                factory.createCallExpression(
                    factory.createPropertyAccessExpression(
                        factory.createIdentifier( 'Symbol' ),
                        'for'
                    ),
                    undefined,
                    [factory.createStringLiteral( symbolKey )]
                )
            ),
            SyntaxKind.EqualsToken,
            value
        )
    );

const injectableMeta = ( kind: string, token: string, scope?: number ): any =>
{
    const props: any[] =
    [
        factory.createPropertyAssignment( 'kind', factory.createStringLiteral( kind )),
        factory.createPropertyAssignment( 'token', factory.createStringLiteral( token ))
    ];

    if( scope !== undefined )
    {
        props.push( factory.createPropertyAssignment( 'scope', factory.createNumericLiteral( String( scope ))));
    }

    return factory.createObjectLiteralExpression( props, true );
};

interface NeededEmitLocals {
    validators           : Set<string>
    parsers              : Set<string>
    serializers          : Set<string>
    hasBranchSerializers : boolean
}

/**
 * The registry is program-wide, so a file must only declare the emit locals its own
 * endpoints reach — otherwise every file would carry every expression in the program.
 * Nested refs are referenced as `__val_` / `__parse_` / `__ser_<hash>` inside each
 * expression, so the set is closed transitively.
 */
function neededEmitLocals( endpoints: readonly any[], registry: ProjectRegistry, fileName: string ): NeededEmitLocals
{
    const needed: NeededEmitLocals = {
        validators           : new Set(),
        parsers              : new Set(),
        serializers          : new Set(),
        hasBranchSerializers : false
    };
    const queue: Array<{ kind : 'validators' | 'parsers' | 'serializers', hash : string }> = [];

    const request = ( kind: 'validators' | 'parsers' | 'serializers', hash: unknown ) =>
    {
        if( typeof hash !== 'string' || hash === '' || needed[kind].has( hash )) { return }

        if( !registry[kind].has( hash )) { return }
        needed[kind].add( hash );
        queue.push({ kind, hash });
    };

    const scanMetadata = ( value: any ) =>
    {
        if( !value || typeof value !== 'object' ) { return }

        if( Array.isArray( value ))
        {
            for( const item of value ) { scanMetadata( item ) }

            return;
        }

        for( const [ key, nested ] of Object.entries( value ))
        {
            if( key === 'validator' || key === 'returnTypeValidator' ) { request( 'validators', nested ) }
            else if( key === 'returnTypeSerializer' ) { request( 'serializers', nested ) }
            else if( key === 'branchSerializers' && Array.isArray( nested ))
            {
                if( nested.length > 0 )
                {
                    needed.hasBranchSerializers = true;

                    for( const hash of nested )
                    {
                        request( 'serializers', hash );
                    }
                }
            }
            else if( key === 'parser' || key === 'parserQuery' ) { request( 'parsers', nested ) }
            else { scanMetadata( nested ) }
        }
    };

    for( const endpoint of endpoints ) { scanMetadata( endpoint ) }

    for( const [ , info ] of registry.guards.entries())
    {
        if( info.path !== fileName ){ continue }

        scanMetadata( info.params );
    }

    while( queue.length > 0 )
    {
        const { kind, hash } = queue.pop()!;
        const expression = registry[kind].get( hash )!;
        const walk = ( node: any ) =>
        {
            if( isIdentifier( node ))
            {
                if( node.text.startsWith( '__val_' )) { request( 'validators', node.text.slice( 6 )) }
                else if( node.text.startsWith( '__parse_' )) { request( 'parsers', node.text.slice( 8 )) }
                else if( node.text.startsWith( '__ser_' )) { request( 'serializers', node.text.slice( 6 )) }
            }
            forEachChild( node, walk );
        };
        walk( expression );
    }

    return needed;
}

function hasAnyNeeded( needed: NeededEmitLocals ): boolean
{
    return needed.validators.size > 0 || needed.parsers.size > 0 || needed.serializers.size > 0 || needed.hasBranchSerializers;
}

/**
 * Emit locals are file-local `const __val_` / `__parse_` / `__ser_<hash>`, so direct
 * tree-shakeable runtime imports (or CJS-safe namespace + destructuring) come first.
 */
function emitLocalPrepends(
    registry   : ProjectRegistry,
    needed     : NeededEmitLocals,
    existing   : readonly any[],
    cjsCompat  : boolean
): any[]
{
    if( !hasAnyNeeded( needed )) { return [] }

    const takenNames = new Set<string>();

    for( const hash of needed.validators ) { takenNames.add( `__val_${hash}` ) }

    for( const hash of needed.parsers ) { takenNames.add( `__parse_${hash}` ) }

    for( const hash of needed.serializers ) { takenNames.add( `__ser_${hash}` ) }

    if( needed.hasBranchSerializers ) { takenNames.add( '__withSer' ) }

    const rewriter = createRuntimeImportRewriter( existing, takenNames );
    const localDecls: any[] = [];

    const emitMap = (
        map     : Map<string, any>,
        hashes  : Set<string>,
        prefix  : string,
        rewrite : ( expr: any ) => any
    ) =>
    {
        for( const [ hash, expr ] of map.entries())
        {
            if( !hashes.has( hash )) { continue }
            const name = `${prefix}${hash}`;

            if( !hasVariableDeclaration( existing, name ) && !hasVariableDeclaration( localDecls, name ))
            {
                localDecls.push(
                    factory.createVariableStatement(
                        undefined,
                        factory.createVariableDeclarationList([
                            factory.createVariableDeclaration(
                                factory.createIdentifier( name ),
                                undefined,
                                undefined,
                                rewrite( detachGeneratedExpression( expr ))
                            )
                        ], NodeFlags.Const )
                    )
                );
            }
        }
    };

    emitMap( registry.validators, needed.validators, '__val_', ( expr ) => rewriter.rewriteValidator( expr ));
    emitMap( registry.parsers, needed.parsers, '__parse_', ( expr ) => rewriter.rewriteRuntime( expr, 'parse' ));
    emitMap( registry.serializers, needed.serializers, '__ser_', ( expr ) => rewriter.rewriteRuntime( expr, 'serialize' ));

    if( needed.hasBranchSerializers && !hasVariableDeclaration( existing, '__withSer' ) && !hasVariableDeclaration( localDecls, '__withSer' ))
    {
        localDecls.push( createWithSerStatement());
    }

    const { imports, locals } = rewriter.buildImports( cjsCompat );

    return [ ...imports, ...locals, ...localDecls ];
}

function createWithSerStatement(): any
{
    const f = factory;
    const paramV = f.createParameterDeclaration( undefined, undefined, 'v' );
    const paramS = f.createParameterDeclaration( undefined, undefined, 's' );

    const condNull = f.createBinaryExpression( f.createIdentifier( 'v' ), SyntaxKind.ExclamationEqualsEqualsToken, f.createNull());
    const typeofV = f.createTypeOfExpression( f.createIdentifier( 'v' ));
    const condObj = f.createBinaryExpression( typeofV, SyntaxKind.EqualsEqualsEqualsToken, f.createStringLiteral( 'object' ));
    const condOuter = f.createBinaryExpression( condNull, SyntaxKind.AmpersandAmpersandToken, condObj );

    const typeofThen = f.createTypeOfExpression( f.createPropertyAccessExpression( f.createIdentifier( 'v' ), 'then' ));
    const condThen = f.createBinaryExpression( typeofThen, SyntaxKind.EqualsEqualsEqualsToken, f.createStringLiteral( 'function' ));

    const thenCall = f.createCallExpression(
        f.createPropertyAccessExpression( f.createIdentifier( 'v' ), 'then' ),
        undefined,
        [
            f.createArrowFunction(
                undefined,
                undefined,
                [ f.createParameterDeclaration( undefined, undefined, 'r' ) ],
                undefined,
                undefined,
                f.createCallExpression( f.createIdentifier( '__withSer' ), undefined, [ f.createIdentifier( 'r' ), f.createIdentifier( 's' ) ])
            )
        ]
    );

    const getWeakMap = f.createBinaryExpression(
        f.createElementAccessExpression(
            f.createIdentifier( 'globalThis' ),
            f.createCallExpression(
                f.createPropertyAccessExpression( f.createIdentifier( 'Symbol' ), 'for' ),
                undefined,
                [ f.createStringLiteral( 'webergency.server.branchSerializers' ) ]
            )
        ),
        SyntaxKind.BarBarEqualsToken,
        f.createNewExpression( f.createIdentifier( 'WeakMap' ), undefined, [])
    );

    const setCall = f.createCallExpression(
        f.createPropertyAccessExpression( f.createParenthesizedExpression( getWeakMap ), 'set' ),
        undefined,
        [ f.createIdentifier( 'v' ), f.createIdentifier( 's' ) ]
    );
    const commaExpr = f.createBinaryExpression( setCall, SyntaxKind.CommaToken, f.createIdentifier( 'v' ));

    const innerTernary = f.createConditionalExpression(
        condThen,
        f.createToken( SyntaxKind.QuestionToken ),
        thenCall,
        f.createToken( SyntaxKind.ColonToken ),
        f.createParenthesizedExpression( commaExpr )
    );

    const outerTernary = f.createConditionalExpression(
        condOuter,
        f.createToken( SyntaxKind.QuestionToken ),
        innerTernary,
        f.createToken( SyntaxKind.ColonToken ),
        f.createIdentifier( 'v' )
    );

    const arrowFn = f.createArrowFunction( undefined, undefined, [ paramV, paramS ], undefined, undefined, outerTernary );

    return f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList([
            f.createVariableDeclaration( '__withSer', undefined, undefined, arrowFn )
        ], NodeFlags.Const )
    );
}

/**
 * The AOT emit: `Symbol.for( 'webergency.server.*' )` metadata written onto every class the
 * analysis pass recognised, so the runtime needs no reflection and no decorator side effects.
 */
function metadataAppends( registry: ProjectRegistry, fileName: string, fileEndpoints: readonly any[]): any[]
{
    const appends: any[] = [];
    const endpointsByController = new Map<string, any[]>();

    for( const ep of fileEndpoints )
    {
        const list = endpointsByController.get( ep.controller ) || [];
        list.push( ep );
        endpointsByController.set( ep.controller, list );
    }

    for( const [name, info] of registry.guards.entries())
    {
        if( info.path !== fileName ){ continue }

        const scope = registry.providers.get( name )?.scope;
        appends.push( symbolAssign( name, 'webergency.server.injectable', injectableMeta( 'guard', name, scope )));
        appends.push( symbolAssign(
            name,
            'webergency.server.guard',
            objectToExpression({
                params  : info.params || [],
                isAsync : !!info.isAsync
            })
        ));
    }

    for( const [name, info] of registry.interceptors.entries())
    {
        if( info.path !== fileName ){ continue }
        appends.push( symbolAssign( name, 'webergency.server.injectable', injectableMeta( 'interceptor', name, registry.providers.get( name )?.scope )));
    }

    for( const [name, info] of registry.providers.entries())
    {
        if( info.path !== fileName ){ continue }

        if( registry.controllers.has( name ) || registry.guards.has( name ) || registry.interceptors.has( name ))
        {
            continue;
        }
        appends.push( symbolAssign( name, 'webergency.server.injectable', injectableMeta( 'provider', name, info.scope )));
    }

    for( const [name, info] of registry.controllers.entries())
    {
        if( info.path !== fileName ){ continue }
        const endpoints = endpointsByController.get( name ) || [];
        appends.push(
            symbolAssign(
                name,
                'webergency.server.controller',
                factory.createObjectLiteralExpression([
                    factory.createPropertyAssignment(
                        'endpoints',
                        factory.createArrayLiteralExpression(
                            endpoints.map( ep => objectToExpression( ep )),
                            true
                        )
                    )
                ], true )
            )
        );
        appends.push( symbolAssign( name, 'webergency.server.injectable', injectableMeta( 'controller', name, info.scope ?? registry.providers.get( name )?.scope )));
    }

    for( const [name, info] of registry.modules.entries())
    {
        if( info.path !== fileName ){ continue }

        const props: any[] = [];

        if( info.global )
        {
            props.push( factory.createPropertyAssignment( 'global', factory.createTrue()));
        }

        for( const key of [ 'controllers', 'providers', 'guards', 'interceptors', 'imports', 'exports' ] as const )
        {
            const names = info[key];

            if( !names || names.length === 0 ){ continue }

            props.push(
                factory.createPropertyAssignment(
                    key,
                    factory.createArrayLiteralExpression( names, true )
                )
            );
        }

        if( info.files !== undefined )
        {
            props.push( factory.createPropertyAssignment( 'files', objectToExpression( info.files )));
        }

        if( info.reviver !== undefined )
        {
            props.push( factory.createPropertyAssignment( 'reviver', objectToExpression( info.reviver )));
        }

        appends.push( symbolAssign( name, 'webergency.server.module', factory.createObjectLiteralExpression( props, true )));
    }

    return appends;
}

/** What ts-patch hands a plugin as its fourth argument; only the sink matters here. */
export interface PluginExtras {
    addDiagnostic? : DiagnosticSink
}

interface ProgramAnalysis {
    registry        : ProjectRegistry
    /** Endpoints contributed by each file, so a re-transform replaces rather than appends. */
    endpointsByFile : Map<string, any[]>
}

/**
 * One registry per program instead of per file: a type shared by two controllers is hashed
 * and built once, and provider discovery no longer depends on which file compiles first.
 * Emission stays per file because controller modules cannot import validators from each
 * other without risking cycles between them.
 */
const analyses = new WeakMap<object, ProgramAnalysis>();

function analysisFor( program: any ): ProgramAnalysis
{
    const key = getProgramCacheKey( program );
    let analysis = analyses.get( key );

    if( !analysis )
    {
        analysis = { registry : createRegistry(), endpointsByFile : new Map() };
        analyses.set( key, analysis );
    }

    return analysis;
}

/**
 * @param pluginConfig ts-patch passes its `{ transform: ... }` entry here; unused.
 * @param extras when the host supports it, decorator problems are reported as diagnostics
 *        instead of thrown, so a build shows `error TS90001` and exits non-zero like tsc.
 */
export default function compilerPlugin( program: any, pluginConfig?: unknown, extras?: PluginExtras ) 
{
    // Binding the program sets node parent pointers, without which node.getText() below
    // cannot reach its source file.
    getProgramChecker( program );

    return ( context?: any ) => 
    {
        return ( sourceFile: any ) => 
        {
            // 1. Check if the file has any class with a framework decorator or standalone Guard/Interceptor
            let shouldProcess = false;
            const checkNode = ( node: any ) => 
            {
                if( isClassDeclaration( node ) && isRelevantSourceClass( node )) 
                {
                    shouldProcess = true;
                }

                if( !shouldProcess ) 
                {
                    forEachChild( node, checkNode );
                }
            };
            checkNode( sourceFile );

            if( !shouldProcess ) 
            {
                return sourceFile;
            }

            // 2. Run our standard analysis transformer on this file to collect all endpoints and validators
            const { registry, endpointsByFile } = analysisFor( program );
            const previous = endpointsByFile.get( sourceFile.fileName );

            if( previous )
            {
                // Transforming the same file twice under one program must not double its endpoints.
                const stale = new Set( previous );
                registry.endpoints = registry.endpoints.filter( ep => !stale.has( ep ));
            }

            const firstEndpoint = registry.endpoints.length;
            const diagnostics = new DiagnosticReporter( extras?.addDiagnostic );
            const runTransform = transformer( program, registry, diagnostics )( context );
            const transformedSourceFile = runTransform( sourceFile );

            diagnostics.throwIfErrors();

            const fileEndpoints = registry.endpoints.slice( firstEndpoint );
            endpointsByFile.set( sourceFile.fileName, fileEndpoints );

            // 3. Emit Symbol.for AOT meta on classes (no process-global registry)
            const needed = neededEmitLocals( fileEndpoints, registry, sourceFile.fileName );
            const cjsCompat = isCommonJsEmit( sourceFile, program );
            const prepends = emitLocalPrepends( registry, needed, transformedSourceFile.statements, cjsCompat );
            const appends = metadataAppends( registry, sourceFile.fileName, fileEndpoints );

            const prependIndex = findAfterLeadingDeclarations( transformedSourceFile.statements );
            const mergedStatements = [
                ...transformedSourceFile.statements.slice( 0, prependIndex ),
                ...prepends,
                ...transformedSourceFile.statements.slice( prependIndex )
            ];
            const insertIndex = findInsertionIndex( mergedStatements );

            const finalStatements = [
                ...mergedStatements.slice( 0, insertIndex ),
                ...appends,
                ...mergedStatements.slice( insertIndex )
            ];

            return factory.updateSourceFile( transformedSourceFile, finalStatements );
        };
    };
}

function isHoistedVariableStatement( s: any ): boolean
{
    if( !isVariableStatement( s )){ return false }

    for( const decl of s.declarationList.declarations )
    {
        if( isIdentifier( decl.name ))
        {
            if( !isHoistedIdentName( decl.name.text )){ return false }
        }
        else if( decl.name.kind === SyntaxKind.ObjectBindingPattern && decl.name.elements.length > 0 )
        {
            const allTcBindings = decl.name.elements.every(
                ( el: any ) => !isOmittedExpression( el ) && isIdentifier( el.name ) && el.name.text.startsWith( '__tc_' )
            );

            if( !allTcBindings ){ return false }
        }
        else
        {
            return false;
        }
    }

    return true;
}

/** Finds the first statement at or after startIndex that is not a leading import, type declaration, or hoisted validator. */
function findAfterLeadingDeclarations( statements: readonly any[], startIndex = 0 ): number
{
    for( let i = startIndex; i < statements.length; i++ )
    {
        const s = statements[i];

        if( isImportDeclaration( s ) || isInterfaceDeclaration( s ) || isTypeAliasDeclaration( s ) || isHoistedVariableStatement( s ))
        {
            continue;
        }

        return i;
    }

    return statements.length;
}

/** Metadata assignments go after the last class declaration but before runtime statements. */
function findInsertionIndex( statements: readonly any[]): number
{
    let lastClassIndex = -1;

    for( let i = 0; i < statements.length; i++ )
    {
        if( isClassDeclaration( statements[i]))
        {
            lastClassIndex = i;
        }
    }

    return findAfterLeadingDeclarations( statements, lastClassIndex !== -1 ? lastClassIndex + 1 : 0 );
}

function isHoistedIdentName( text: string ): boolean
{
    return (
        text === '__withSer'
        || text.startsWith( '__val_' )
        || text.startsWith( '__parse_' )
        || text.startsWith( '__ser_' )
        || text.startsWith( '__tc_' )
        || text.startsWith( '__tcMod_' )
    );
}

function bindingPatternHasName( pattern: any, name: string ): boolean
{
    if( isIdentifier( pattern ))
    {
        return pattern.text === name;
    }

    for( const element of pattern.elements )
    {
        if( isOmittedExpression( element )){ continue }

        if( bindingPatternHasName( element.name, name ))
        {
            return true;
        }
    }

    return false;
}

function hasVariableDeclaration( statements: readonly any[], name: string ): boolean 
{
    for( const statement of statements ) 
    {
        if( isVariableStatement( statement )) 
        {
            for( const decl of statement.declarationList.declarations ) 
            {
                if( bindingPatternHasName( decl.name, name )) 
                {
                    return true;
                }
            }
        }
        else if( isImportDeclaration( statement ))
        {
            const clause = statement.importClause;

            if( !clause ){ continue }

            if( clause.name && clause.name.text === name )
            {
                return true;
            }

            const bindings = clause.namedBindings;

            if( !bindings ){ continue }

            if( isNamespaceImport( bindings ) && bindings.name.text === name )
            {
                return true;
            }

            if( isNamedImports( bindings ))
            {
                for( const spec of bindings.elements )
                {
                    if( spec.name.text === name )
                    {
                        return true;
                    }
                }
            }
        }
        else if(( isFunctionDeclaration( statement ) || isClassDeclaration( statement )) && statement.name?.text === name )
        {
            return true;
        }
    }

    return false;
}
