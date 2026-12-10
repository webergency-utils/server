import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import path from 'node:path';
import { createRegistry, generateManifestCode } from '../src/compiler/transformer.js';

describe( 'generateManifestCode', () =>
{
    it( 'should emit imports, registrations, validators, and endpoints', () =>
    {
        // Arrange
        const registry = createRegistry();
        const root = path.resolve( '/proj/src' );
        registry.controllers.set( 'AppController', {
            path       : path.join( root, 'app.controller.ts' ),
            injections : new Map()
        });
        registry.guards.set( 'AuthGuard', { path : path.join( root, 'auth.guard.ts' ), params : [] });
        registry.interceptors.set( 'LogInterceptor', { path : path.join( root, 'log.interceptor.ts' ) });
        registry.providers.set( 'AppService', { path : path.join( root, 'app.service.ts' ) });
        registry.modules.set( 'AppModule', { path : path.join( root, 'app.module.ts' ) });
        registry.externalManifests.add( path.join( root, 'vendor/_metadata.manifest.js' ));
        registry.validators.set( 'abc123', ts.factory.createIdentifier( 'validators.string' ));
        registry.parsers.set( 'abc123_strip_json', ts.factory.createIdentifier( '(__parse_abc123_strip_json)' ));
        registry.serializers.set( 'abc123_strip_json', ts.factory.createIdentifier( '(__ser_abc123_strip_json)' ));
        registry.endpoints.push({
            httpMethod           : 'GET',
            path                 : '/hi',
            controller           : 'AppController',
            methodName           : 'hi',
            guards               : [{ type : 'class', name : 'AuthGuard' }],
            interceptors         : [],
            params               : [{ source : 'Body', parser : 'abc123_strip_json', parserQuery : 'abc123_strip_json' }],
            returnTypeValidator  : 'abc123',
            returnTypeSerializer : 'abc123_strip_json',
            meta                 : { custom : { __raw_code__ : 'Date.now()' } }
        });

        // Act
        const code = generateManifestCode( registry, new Map(), path.join( root, '_metadata.manifest.js' ));

        // Assert
        expect( code ).toContain( "registerGuard('AuthGuard'" );
        expect( code ).toContain( "registerInterceptor('LogInterceptor'" );
        expect( code ).toContain( "registerController('AppController'" );
        expect( code ).toContain( "registerProvider('AppService'" );
        expect( code ).toContain( "registerModule('AppModule'" );
        expect( code ).toContain( "import * as __tcValidators from '@webergency-utils/typechecker/runtime/validators'" );
        expect( code ).toContain( "import * as __tcParse from '@webergency-utils/typechecker/runtime/parse'" );
        expect( code ).toContain( "import * as __tcSerialize from '@webergency-utils/typechecker/runtime/serialize'" );
        expect( code ).toContain( 'const __tcRuntime = { ...__tcValidators, ...__tcParse, ...__tcSerialize };' );
        expect( code ).toContain( 'const validators = __tcValidators.validators' );
        expect( code ).not.toContain( "'@webergency-utils/typechecker/runtime'" );
        expect( code ).toContain( 'EXTERNAL MANIFESTS' );
        expect( code ).toContain( 'var __val_abc123' );
        expect( code ).toContain( 'var __parse_abc123_strip_json' );
        expect( code ).toContain( 'var __ser_abc123_strip_json' );
        expect( code ).toContain( 'parser: __parse_abc123_strip_json' );
        expect( code ).toContain( 'returnTypeSerializer: __ser_abc123_strip_json' );
        expect( code ).toContain( 'registerEndpoint' );
    });
});
