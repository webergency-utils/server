import ts from 'typescript';
import { ProjectRegistry, createRegistry } from './registry.js';
import { transformer } from './endpoint-analyzer.js';
import { isRelevantSourceClass } from './decorator-config.js';
import { objectToExpression } from './manifest.js';
import { detachGeneratedExpression } from './detach-generated.js';
import { DiagnosticReporter, DiagnosticSink } from './diagnostics.js';

const symbolAssign = ( className: string, symbolKey: string, value: ts.Expression ): ts.Statement =>
    ts.factory.createExpressionStatement(
        ts.factory.createBinaryExpression(
            ts.factory.createElementAccessExpression(
                ts.factory.createIdentifier( className ),
                ts.factory.createCallExpression(
                    ts.factory.createPropertyAccessExpression(
                        ts.factory.createIdentifier( 'Symbol' ),
                        'for'
                    ),
                    undefined,
                    [ts.factory.createStringLiteral( symbolKey )]
                )
            ),
            ts.SyntaxKind.EqualsToken,
            value
        )
    );

const injectableMeta = ( kind: string, token: string, scope?: number ): ts.Expression =>
{
    const props: ts.ObjectLiteralElementLike[] =
    [
        ts.factory.createPropertyAssignment( 'kind', ts.factory.createStringLiteral( kind )),
        ts.factory.createPropertyAssignment( 'token', ts.factory.createStringLiteral( token ))
    ];

    if( scope !== undefined )
    {
        props.push( ts.factory.createPropertyAssignment( 'scope', ts.factory.createNumericLiteral( String( scope ))));
    }

    return ts.factory.createObjectLiteralExpression( props, true );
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
        const walk = ( node: ts.Node ) =>
        {
            if( ts.isIdentifier( node ))
            {
                if( node.text.startsWith( '__val_' )) { request( 'validators', node.text.slice( 6 )) }
                else if( node.text.startsWith( '__parse_' )) { request( 'parsers', node.text.slice( 8 )) }
                else if( node.text.startsWith( '__ser_' )) { request( 'serializers', node.text.slice( 6 )) }
            }
            ts.forEachChild( node, walk );
        };
        walk( expression );
    }

    return needed;
}

function hasAnyNeeded( needed: NeededEmitLocals ): boolean
{
    return needed.validators.size > 0 || needed.parsers.size > 0 || needed.serializers.size > 0 || needed.hasBranchSerializers;
}

const TC_RUNTIME_VALIDATORS = '@webergency-utils/typechecker/runtime/validators';
const TC_RUNTIME_PARSE      = '@webergency-utils/typechecker/runtime/parse';
const TC_RUNTIME_SERIALIZE  = '@webergency-utils/typechecker/runtime/serialize';

const VALIDATOR_ONLY_RUNTIME_PROPS = new Set([
    'hasOnlyAllowedKeys',
    'hasUniqueItems',
    'isFormatValid',
    'isMaxDateValid',
    'isMinDateValid',
    'isMultipleOfValid'
]);

function expressionsNeedValidatorRuntime( registry: ProjectRegistry, needed: NeededEmitLocals ): boolean
{
    if( needed.validators.size > 0 ){ return true }

    let found = false;

    const visit = ( node: ts.Node ) =>
    {
        if( found ){ return }

        if(
            ts.isPropertyAccessExpression( node )
            && ts.isIdentifier( node.expression )
            && node.expression.text === '__tcRuntime'
            && VALIDATOR_ONLY_RUNTIME_PROPS.has( node.name.text )
        )
        {
            found = true;

            return;
        }

        ts.forEachChild( node, visit );
    };

    for( const hash of needed.parsers )
    {
        const expr = registry.parsers.get( hash );

        if( expr ){ visit( expr ) }

        if( found ){ return true }
    }

    for( const hash of needed.serializers )
    {
        const expr = registry.serializers.get( hash );

        if( expr ){ visit( expr ) }

        if( found ){ return true }
    }

    return false;
}

function createNamespaceImport( ident: string, moduleName: string ): ts.ImportDeclaration
{
    return ts.factory.createImportDeclaration(
        undefined,
        ts.factory.createImportClause(
            false,
            undefined,
            ts.factory.createNamespaceImport( ts.factory.createIdentifier( ident ))
        ),
        ts.factory.createStringLiteral( moduleName ),
        undefined
    );
}

/** Emit locals are file-local `const __val_` / `__parse_` / `__ser_<hash>`, so imports come first. */
function emitLocalPrepends( registry: ProjectRegistry, needed: NeededEmitLocals, existing: readonly ts.Statement[]): ts.Statement[]
{
    const prepends: ts.Statement[] = [];

    if( !hasAnyNeeded( needed )) { return prepends }

    const needsValidatorsMod = expressionsNeedValidatorRuntime( registry, needed );
    const needsParseMod = needed.parsers.size > 0;
    const needsSerializeMod = needed.serializers.size > 0;
    const activeMods: Array<{ ident : string, module : string }> = [];

    if( needsValidatorsMod ){ activeMods.push({ ident : '__tcValidators', module : TC_RUNTIME_VALIDATORS }) }

    if( needsParseMod ){ activeMods.push({ ident : '__tcParse', module : TC_RUNTIME_PARSE }) }

    if( needsSerializeMod ){ activeMods.push({ ident : '__tcSerialize', module : TC_RUNTIME_SERIALIZE }) }

    let validatorsSourceIdent = '__tcRuntime';

    if( activeMods.length > 0 && !hasVariableDeclaration( existing, '__tcRuntime' ))
    {
        if( activeMods.length === 1 )
        {
            const only = activeMods[0];

            if( !hasNamespaceImport( existing, '__tcRuntime', only.module ))
            {
                prepends.push( createNamespaceImport( '__tcRuntime', only.module ));
            }
        }
        else
        {
            for( const mod of activeMods )
            {
                if( !hasNamespaceImport( existing, mod.ident, mod.module ))
                {
                    prepends.push( createNamespaceImport( mod.ident, mod.module ));
                }
            }

            prepends.push(
                ts.factory.createVariableStatement(
                    undefined,
                    ts.factory.createVariableDeclarationList([
                        ts.factory.createVariableDeclaration(
                            ts.factory.createIdentifier( '__tcRuntime' ),
                            undefined,
                            undefined,
                            ts.factory.createObjectLiteralExpression(
                                activeMods.map( mod => ts.factory.createSpreadAssignment( ts.factory.createIdentifier( mod.ident ))),
                                false
                            )
                        )
                    ], ts.NodeFlags.Const )
                )
            );

            if( needsValidatorsMod )
            {
                validatorsSourceIdent = '__tcValidators';
            }
        }
    }

    if( needed.validators.size > 0 && !hasVariableDeclaration( existing, 'validators' ) && !hasVariableDeclaration( prepends, 'validators' ))
    {
        prepends.push(
            ts.factory.createVariableStatement(
                undefined,
                ts.factory.createVariableDeclarationList([
                    ts.factory.createVariableDeclaration(
                        ts.factory.createIdentifier( 'validators' ),
                        undefined,
                        undefined,
                        ts.factory.createPropertyAccessExpression(
                            ts.factory.createIdentifier( validatorsSourceIdent ),
                            'validators'
                        )
                    )
                ], ts.NodeFlags.Const )
            )
        );
    }

    const emitMap = (
        map     : Map<string, ts.Expression>,
        hashes  : Set<string>,
        prefix  : string
    ) =>
    {
        for( const [ hash, expr ] of map.entries())
        {
            if( !hashes.has( hash )) { continue }
            const name = `${prefix}${hash}`;

            if( !hasVariableDeclaration( existing, name ) && !hasVariableDeclaration( prepends, name ))
            {
                prepends.push(
                    ts.factory.createVariableStatement(
                        undefined,
                        ts.factory.createVariableDeclarationList([
                            ts.factory.createVariableDeclaration(
                                ts.factory.createIdentifier( name ),
                                undefined,
                                undefined,
                                detachGeneratedExpression( expr )
                            )
                        ], ts.NodeFlags.Const )
                    )
                );
            }
        }
    };

    emitMap( registry.validators, needed.validators, '__val_' );
    emitMap( registry.parsers, needed.parsers, '__parse_' );
    emitMap( registry.serializers, needed.serializers, '__ser_' );

    if( needed.hasBranchSerializers && !hasVariableDeclaration( existing, '__withSer' ) && !hasVariableDeclaration( prepends, '__withSer' ))
    {
        prepends.push( createWithSerStatement());
    }

    return prepends;
}

function createWithSerStatement(): ts.Statement
{
    const f = ts.factory;
    const paramV = f.createParameterDeclaration( undefined, undefined, 'v' );
    const paramS = f.createParameterDeclaration( undefined, undefined, 's' );

    const condNull = f.createBinaryExpression( f.createIdentifier( 'v' ), ts.SyntaxKind.ExclamationEqualsEqualsToken, f.createNull());
    const typeofV = f.createTypeOfExpression( f.createIdentifier( 'v' ));
    const condObj = f.createBinaryExpression( typeofV, ts.SyntaxKind.EqualsEqualsEqualsToken, f.createStringLiteral( 'object' ));
    const condOuter = f.createBinaryExpression( condNull, ts.SyntaxKind.AmpersandAmpersandToken, condObj );

    const typeofThen = f.createTypeOfExpression( f.createPropertyAccessExpression( f.createIdentifier( 'v' ), 'then' ));
    const condThen = f.createBinaryExpression( typeofThen, ts.SyntaxKind.EqualsEqualsEqualsToken, f.createStringLiteral( 'function' ));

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
        ts.SyntaxKind.BarBarEqualsToken,
        f.createNewExpression( f.createIdentifier( 'WeakMap' ), undefined, [])
    );

    const setCall = f.createCallExpression(
        f.createPropertyAccessExpression( f.createParenthesizedExpression( getWeakMap ), 'set' ),
        undefined,
        [ f.createIdentifier( 'v' ), f.createIdentifier( 's' ) ]
    );
    const commaExpr = f.createBinaryExpression( setCall, ts.SyntaxKind.CommaToken, f.createIdentifier( 'v' ));

    const innerTernary = f.createConditionalExpression(
        condThen,
        f.createToken( ts.SyntaxKind.QuestionToken ),
        thenCall,
        f.createToken( ts.SyntaxKind.ColonToken ),
        f.createParenthesizedExpression( commaExpr )
    );

    const outerTernary = f.createConditionalExpression(
        condOuter,
        f.createToken( ts.SyntaxKind.QuestionToken ),
        innerTernary,
        f.createToken( ts.SyntaxKind.ColonToken ),
        f.createIdentifier( 'v' )
    );

    const arrowFn = f.createArrowFunction( undefined, undefined, [ paramV, paramS ], undefined, undefined, outerTernary );

    return f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList([
            f.createVariableDeclaration( '__withSer', undefined, undefined, arrowFn )
        ], ts.NodeFlags.Const )
    );
}

/**
 * The AOT emit: `Symbol.for( 'webergency.server.*' )` metadata written onto every class the
 * analysis pass recognised, so the runtime needs no reflection and no decorator side effects.
 */
function metadataAppends( registry: ProjectRegistry, fileName: string, fileEndpoints: readonly any[]): ts.Statement[]
{
    const appends: ts.Statement[] = [];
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
                ts.factory.createObjectLiteralExpression([
                    ts.factory.createPropertyAssignment(
                        'endpoints',
                        ts.factory.createArrayLiteralExpression(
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

        const props: ts.ObjectLiteralElementLike[] = [];

        if( info.global )
        {
            props.push( ts.factory.createPropertyAssignment( 'global', ts.factory.createTrue()));
        }

        for( const key of [ 'controllers', 'providers', 'guards', 'interceptors', 'imports', 'exports' ] as const )
        {
            const names = info[key];

            if( !names || names.length === 0 ){ continue }

            props.push(
                ts.factory.createPropertyAssignment(
                    key,
                    ts.factory.createArrayLiteralExpression( names, true )
                )
            );
        }

        if( info.files !== undefined )
        {
            props.push( ts.factory.createPropertyAssignment( 'files', objectToExpression( info.files )));
        }

        if( info.reviver !== undefined )
        {
            props.push( ts.factory.createPropertyAssignment( 'reviver', objectToExpression( info.reviver )));
        }

        appends.push( symbolAssign( name, 'webergency.server.module', ts.factory.createObjectLiteralExpression( props, true )));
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
const analyses = new WeakMap<ts.Program, ProgramAnalysis>();

function analysisFor( program: ts.Program ): ProgramAnalysis
{
    let analysis = analyses.get( program );

    if( !analysis )
    {
        analysis = { registry : createRegistry(), endpointsByFile : new Map() };
        analyses.set( program, analysis );
    }

    return analysis;
}

/**
 * @param pluginConfig ts-patch passes its `{ transform: ... }` entry here; unused.
 * @param extras when the host supports it, decorator problems are reported as diagnostics
 *        instead of thrown, so a build shows `error TS90001` and exits non-zero like tsc.
 */
export default function compilerPlugin( program: ts.Program, pluginConfig?: unknown, extras?: PluginExtras ) 
{
    // Binding the program sets node parent pointers, without which node.getText() below
    // cannot reach its source file.
    program.getTypeChecker();

    return ( context: ts.TransformationContext ) => 
    {
        return ( sourceFile: ts.SourceFile ) => 
        {
            // 1. Check if the file has any class with a framework decorator or standalone Guard/Interceptor
            let shouldProcess = false;
            const checkNode = ( node: ts.Node ) => 
            {
                if( ts.isClassDeclaration( node ) && isRelevantSourceClass( node )) 
                {
                    shouldProcess = true;
                }

                if( !shouldProcess ) 
                {
                    ts.forEachChild( node, checkNode );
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
            const prepends = emitLocalPrepends( registry, needed, transformedSourceFile.statements );
            const appends = metadataAppends( registry, sourceFile.fileName, fileEndpoints );

            const mergedStatements = [...prepends, ...transformedSourceFile.statements];
            const insertIndex = findInsertionIndex( mergedStatements );

            const finalStatements = [
                ...mergedStatements.slice( 0, insertIndex ),
                ...appends,
                ...mergedStatements.slice( insertIndex )
            ];

            return ts.factory.updateSourceFile( transformedSourceFile, finalStatements );
        };
    };
}

/** Metadata assignments go after the last class declaration but before runtime statements. */
function findInsertionIndex( statements: readonly ts.Statement[]): number 
{
    let lastClassIndex = -1;

    for( let i = 0; i < statements.length; i++ ) 
    {
        if( ts.isClassDeclaration( statements[i])) 
        {
            lastClassIndex = i;
        }
    }

    const startIndex = lastClassIndex !== -1 ? lastClassIndex + 1 : 0;

    for( let i = startIndex; i < statements.length; i++ ) 
    {
        const s = statements[i];

        if( ts.isImportDeclaration( s ) || ts.isInterfaceDeclaration( s ) || ts.isTypeAliasDeclaration( s )) 
        {
            continue;
        }

        if( ts.isVariableStatement( s )) 
        {
            let isPrependedVar = true;

            for( const decl of s.declarationList.declarations ) 
            {
                if( ts.isIdentifier( decl.name )) 
                {
                    const text = decl.name.text;

                    if( text !== 'validators' && text !== '__tcRuntime' && text !== '__withSer' && text !== '__registry' && !text.startsWith( '__val_' ) && !text.startsWith( '__parse_' ) && !text.startsWith( '__ser_' )) 
                    {
                        isPrependedVar = false;
                        break;
                    }
                }
                else 
                {
                    isPrependedVar = false;
                    break;
                }
            }

            if( isPrependedVar ) 
            {
                continue;
            }
        }

        return i;
    }

    return statements.length;
}

function bindingPatternHasName( pattern: ts.BindingName, name: string ): boolean
{
    if( ts.isIdentifier( pattern ))
    {
        return pattern.text === name;
    }

    for( const element of pattern.elements )
    {
        if( ts.isOmittedExpression( element )){ continue }

        if( bindingPatternHasName( element.name, name ))
        {
            return true;
        }
    }

    return false;
}

function hasVariableDeclaration( statements: readonly ts.Statement[], name: string ): boolean 
{
    for( const statement of statements ) 
    {
        if( ts.isVariableStatement( statement )) 
        {
            for( const decl of statement.declarationList.declarations ) 
            {
                if( bindingPatternHasName( decl.name, name )) 
                {
                    return true;
                }
            }
        }
        else if( ts.isImportDeclaration( statement ))
        {
            const clause = statement.importClause;

            if( !clause ){ continue }

            if( clause.name && clause.name.text === name )
            {
                return true;
            }

            const bindings = clause.namedBindings;

            if( !bindings ){ continue }

            if( ts.isNamespaceImport( bindings ) && bindings.name.text === name )
            {
                return true;
            }

            if( ts.isNamedImports( bindings ))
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
        else if(( ts.isFunctionDeclaration( statement ) || ts.isClassDeclaration( statement )) && statement.name?.text === name )
        {
            return true;
        }
    }

    return false;
}

function hasNamespaceImport( statements: readonly ts.Statement[], name: string, moduleName: string ): boolean
{
    for( const statement of statements )
    {
        if( !ts.isImportDeclaration( statement )){ continue }

        if( !ts.isStringLiteral( statement.moduleSpecifier )){ continue }

        if( statement.moduleSpecifier.text !== moduleName ){ continue }

        const bindings = statement.importClause?.namedBindings;

        if( bindings && ts.isNamespaceImport( bindings ) && bindings.name.text === name )
        {
            return true;
        }
    }

    return false;
}
