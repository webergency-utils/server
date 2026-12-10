const { FuzzedDataProvider } = require( '@jazzer.js/core' );
const runtime = require( '../dist-fuzz/runtime.cjs' );

const {
    parseQueryString,
    ParseError,
    createFormBag,
    parseSize,
    mergeSecurityConfigs,
    generateSecurityHeaders,
    pathCompiler,
    pathMatcher,
    pathToRE,
    PathError,
    getContentType,
    Router,
    ApplicationRegistry,
    WebsocketFrame,
    maskPayload,
    MultipartParser,
    MultipartPayload,
    nestFieldName,
    MultiBuffer,
    NdjsonLineFramer,
    parseHeaders,
    parseHeaderValue,
    parseHeaderValueParameter,
    parseContentDisposition,
    extractMultipartBoundary,
    clearHeaderValueCache,
    resolveClientIp,
    normalizeIp,
    ipInCidr,
    compileTrustProxy,
    TRUST_PROXY_LOOPBACK,
    matchWildcard,
    isAllowed,
    mergeCorsConfigs,
    handleCors,
    isPreflight,
    redactSecrets,
    clientErrorBody,
    errorLogFields,
    ServerError,
    httpStatusFromError
} = runtime;

function isExpectedHttpDomainError( e )
{
    if( e instanceof ServerError ){ return true }

    return (
        e instanceof Error
        && e.constructor === Error
        && typeof e.status === 'number'
        && e.status >= 400
        && e.status < 500
    );
}

function isExpectedCompilerParamError( e )
{
    return (
        e instanceof TypeError
        && ( e.message.startsWith( 'Missing parameters:' ) || e.message.startsWith( 'Expected "' ))
    );
}

function toSafeHeaderAscii( value )
{
    let out = '';

    for( let i = 0; i < value.length; i++ )
    {
        const code = value.charCodeAt( i );

        if( code >= 0x20 && code <= 0x7e )
        {
            out += value[i];
        }
    }

    return out.trim();
}

function createFuzzedObject( provider, depth = 0, maxDepth = 3 )
{
    if( depth >= maxDepth )
    {
        const leaf = provider.consumeIntegralInRange( 0, 6 );

        if( leaf === 0 ){ return provider.consumeString( 32 ) }

        if( leaf === 1 ){ return provider.consumeNumber() }

        if( leaf === 2 ){ return provider.consumeBoolean() }

        if( leaf === 3 ){ return null }

        if( leaf === 4 ){ return undefined }

        if( leaf === 5 ){ return provider.consumeIntegralInRange( -1000, 1000 ) }

        return Buffer.from( provider.consumeBytes( 8 ));
    }

    const kind = provider.consumeIntegralInRange( 0, 7 );

    if( kind === 0 ){ return provider.consumeString( 48 ) }

    if( kind === 1 ){ return provider.consumeNumber() }

    if( kind === 2 ){ return provider.consumeBoolean() }

    if( kind === 3 ){ return null }

    if( kind === 4 )
    {
        const len = provider.consumeIntegralInRange( 0, 4 );
        const arr = [];

        for( let i = 0; i < len; i++ )
        {
            arr.push( createFuzzedObject( provider, depth + 1, maxDepth ));
        }

        return arr;
    }

    if( kind === 5 )
    {
        const len = provider.consumeIntegralInRange( 0, 4 );
        const obj = {};
        const secretKeys = [ 'password', 'api_key', 'authorization', 'token', 'set-cookie', 'refreshToken' ];

        for( let i = 0; i < len; i++ )
        {
            const key = provider.consumeBoolean()
                ? provider.pickValue( secretKeys )
                : ( provider.consumeString( 10 ) || `k${i}` );
            obj[key] = createFuzzedObject( provider, depth + 1, maxDepth );
        }

        return obj;
    }

    if( kind === 6 ){ return new Date( provider.consumeIntegralInRange( 0, 2e12 )) }

    return Buffer.from( provider.consumeBytes( 16 ));
}

function fuzzQueryString( provider )
{
    const parts = [];
    const count = provider.consumeIntegralInRange( 0, 8 );

    for( let i = 0; i < count; i++ )
    {
        const key = provider.consumeString( 16 ) || `k${i}`;
        const style = provider.consumeIntegralInRange( 0, 3 );

        if( style === 0 )
        {
            parts.push( encodeURIComponent( key ));
        }
        else if( style === 1 )
        {
            parts.push( `${encodeURIComponent( key )}=${encodeURIComponent( provider.consumeString( 24 ))}` );
        }
        else if( style === 2 )
        {
            parts.push( `${encodeURIComponent( key )}[]=${encodeURIComponent( provider.consumeString( 12 ))}` );
        }
        else
        {
            parts.push( `${encodeURIComponent( key )}[${provider.consumeString( 6 )}]=${encodeURIComponent( provider.consumeString( 12 ))}` );
        }
    }

    return parts.join( '&' );
}

function fuzzPathPattern( provider )
{
    const segments = [];
    const count = provider.consumeIntegralInRange( 1, 6 );

    for( let i = 0; i < count; i++ )
    {
        const kind = provider.consumeIntegralInRange( 0, 3 );

        if( kind === 0 ){ segments.push( provider.consumeString( 12 ).replace( /\//g, '' ) || 'seg' ) }
        else if( kind === 1 ){ segments.push( `:${provider.consumeString( 8 ).replace( /[^a-zA-Z0-9_]/g, '' ) || 'id'}` ) }
        else if( kind === 2 ){ segments.push( `*${provider.consumeString( 6 ).replace( /[^a-zA-Z0-9_]/g, '' ) || 'rest'}` ) }
        else { segments.push( provider.consumeBoolean() ? '' : provider.consumeString( 8 )) }
    }

    return '/' + segments.filter( Boolean ).join( '/' );
}

function fuzzQueryAndForm( provider )
{
    const qs = fuzzQueryString( provider );

    try
    {
        parseQueryString( qs );
        parseQueryString( provider.consumeString( 64 ));
    }
    catch( e )
    {
        if( !( e instanceof ParseError )){ throw e }
    }

    const bag = createFormBag();
    const entries = provider.consumeIntegralInRange( 1, 6 );

    for( let i = 0; i < entries; i++ )
    {
        bag.assign( provider.consumeString( 24 ), provider.consumeString( 24 ));
    }
}

function fuzzSecurityAndContentType( provider )
{
    const sizeInput = provider.pickValue([
        provider.consumeNumber(),
        `${provider.consumeIntegralInRange( 0, 9999 )}b`,
        `${provider.consumeIntegralInRange( 0, 999 )}kb`,
        `${provider.consumeIntegralInRange( 0, 99 )}mb`,
        `${provider.consumeIntegralInRange( 0, 9 )}gb`,
        provider.consumeString( 16 )
    ]);

    try
    {
        parseSize( sizeInput );
    }
    catch( e )
    {
        if( !( e instanceof Error && e.constructor === Error && e.message.startsWith( 'Invalid size format:' ))){ throw e }
    }

    const securityConfigs = [
        undefined,
        true,
        false,
        { maxBodySize : '1mb', frameguard : true },
        {
            hsts                         : { maxAge : provider.consumeIntegralInRange( 0, 1e9 ) },
            referrerPolicy               : provider.consumeString( 32 ),
            permittedCrossDomainPolicies : provider.consumeString( 24 ),
            permissionsPolicy            : { camera : [], geolocation : [ provider.consumeString( 16 ) || 'self' ] },
            allowedHosts                 : [ provider.consumeString( 32 ) || 'example.com' ]
        }
    ];
    const mergedSecurity = mergeSecurityConfigs( securityConfigs );
    generateSecurityHeaders( mergedSecurity );
    generateSecurityHeaders( true );
    generateSecurityHeaders( false );
    generateSecurityHeaders( undefined );

    const fakeReq = {
        headers : {
            get : ( name ) =>
            {
                if( name === 'content-type' )
                {
                    return provider.pickValue([
                        null,
                        'application/json',
                        'application/json; charset=utf-8',
                        'application/x-www-form-urlencoded',
                        'text/plain',
                        provider.consumeString( 32 )
                    ]);
                }

                return null;
            }
        }
    };
    getContentType( fakeReq );
}

function fuzzRouterAndPath( provider )
{
    const pattern = fuzzPathPattern( provider );
    const path = provider.consumeString( 48 ) || '/';

    try
    {
        pathToRE( pattern );
        const matcher = pathMatcher( pattern );
        matcher( path );
        matcher( '/' + provider.consumeString( 24 ));
        const compiler = pathCompiler( pattern );

        try
        {
            compiler({ id : provider.consumeString( 8 ), rest : [ provider.consumeString( 8 ) ] });
        }
        catch( ce )
        {
            if( !isExpectedCompilerParamError( ce )){ throw ce }
        }
    }
    catch( e )
    {
        if( !( e instanceof PathError ) && !isExpectedHttpDomainError( e )){ throw e }
    }

    const registry = new ApplicationRegistry();
    const router = new Router();
    const methods = [ 'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL' ];
    const routeCount = provider.consumeIntegralInRange( 0, 5 );

    for( let i = 0; i < routeCount; i++ )
    {
        try
        {
            router.add({
                httpMethod   : provider.pickValue( methods ),
                path         : fuzzPathPattern( provider ),
                controller   : `C${i}`,
                methodName   : `m${i}`,
                params       : [],
                guards       : [],
                interceptors : [],
                meta         : {}
            });
        }
        catch( e )
        {
            if( !( e instanceof PathError ) && !isExpectedHttpDomainError( e )){ throw e }
        }
    }

    try
    {
        router.find( provider.pickValue( methods ), provider.consumeString( 32 ) || '/' );
    }
    catch( e )
    {
        if( !isExpectedHttpDomainError( e )){ throw e }
    }

    registry.registerController( 'FuzzCtrl', { ping : () => 'pong' });
    registry.getController( 'FuzzCtrl' );
    registry.getEndpoints();
    registry.clear();
}

function fuzzWebsocketFrames( provider )
{
    const rx = new MultiBuffer();
    const state = {};
    const emit = () => {};
    const chunkCount = provider.consumeIntegralInRange( 1, 4 );

    for( let i = 0; i < chunkCount; i++ )
    {
        const raw = Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 0, 96 )));
        rx.append( raw );
        WebsocketFrame.read( rx, emit, { maxPayload : 4096 }, state );
    }

    // Round-trip a masked frame through write -> read
    const tx = new MultiBuffer();
    const payload = provider.consumeBoolean()
        ? provider.consumeString( 64 )
        : Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 0, 140 )));
    const opcode = provider.pickValue([ 0x01, 0x02, 0x09, 0x0a ]);
    WebsocketFrame.write( tx, payload, { mask : true, opcode });
    WebsocketFrame.read( tx, emit, { maxPayload : 4096 }, {});

    const mask = Buffer.from( provider.consumeBytes( 4 ));

    if( mask.length === 4 )
    {
        const toMask = Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 0, 80 )));
        maskPayload( mask, toMask );
    }
}

function fuzzMultiBuffer( provider )
{
    const mb = new MultiBuffer();
    const chunkCount = provider.consumeIntegralInRange( 1, 5 );

    for( let i = 0; i < chunkCount; i++ )
    {
        mb.append( Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 1, 32 ))));
    }

    const needle = Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 0, 8 )));
    const len = mb.length;
    const offset = len > 0 ? provider.consumeIntegralInRange( -len, len ) : 0;

    mb.indexOf( needle, offset );
    mb.partialIndexOf( needle, Math.max( 0, offset ));

    if( needle.length > 0 )
    {
        mb.equals( needle, Math.max( 0, offset ));
    }

    if( len > 0 )
    {
        mb.get( provider.consumeIntegralInRange( -len, len - 1 ));
        const start = provider.consumeIntegralInRange( 0, len );
        const end = provider.consumeIntegralInRange( start, len );
        mb.slice( start, end );
        mb.spliceConcat( 0, provider.consumeIntegralInRange( 0, len ));
    }

    mb.compact();
    mb.clear();
}

async function fuzzMultipart( provider )
{
    nestFieldName( provider.consumeString( 16 ), provider.consumeString( 24 ));

    const boundary = provider.consumeString( 16 ).replace( /[\r\n]/g, '' ) || 'fuzzbound';
    const opts = {
        maxFileSize  : 1024,
        maxFiles     : 8,
        maxFields    : 16,
        maxFieldSize : 512,
        maxTotalSize : 4096
    };

    const chunks = [];

    if( provider.consumeBoolean())
    {
        const fieldName = provider.consumeString( 16 ).replace( /["\r\n]/g, '' ) || 'field';
        const fieldVal = provider.consumeString( 48 );
        const fileName = provider.consumeString( 16 ).replace( /["\r\n]/g, '' ) || 'file.bin';
        const fileBody = Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 0, 128 )));
        const body = Buffer.concat([
            Buffer.from(
                `--${boundary}\r\n`
                + `Content-Disposition: form-data; name="${fieldName}"\r\n\r\n`
                + `${fieldVal}\r\n`
                + `--${boundary}\r\n`
                + `Content-Disposition: form-data; name="upload"; filename="${fileName}"\r\n`
                + 'Content-Type: application/octet-stream\r\n\r\n',
                'utf8'
            ),
            fileBody,
            Buffer.from( `\r\n--${boundary}--\r\n`, 'utf8' )
        ]);
        const splitAt = provider.consumeIntegralInRange( 1, Math.max( 1, body.length ));
        chunks.push( body.subarray( 0, splitAt ), body.subarray( splitAt ));
    }
    else
    {
        const count = provider.consumeIntegralInRange( 1, 4 );

        for( let i = 0; i < count; i++ )
        {
            chunks.push( Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 0, 128 ))));
        }
    }

    const parser = new MultipartParser( boundary, opts );

    try
    {
        for( let i = 0; i < chunks.length; i++ )
        {
            parser.append( chunks[i]);
            await parser.parse();
        }

        const result = await parser.finish();
        MultipartPayload.from( result ).toObject();
    }
    catch( e )
    {
        if( !isExpectedHttpDomainError( e )){ throw e }
    }
}

function fuzzNdjsonFramer( provider )
{
    const framer = new NdjsonLineFramer( 256 );
    const count = provider.consumeIntegralInRange( 1, 4 );

    for( let i = 0; i < count; i++ )
    {
        if( provider.consumeBoolean())
        {
            framer.push( Buffer.from( provider.consumeBytes( provider.consumeIntegralInRange( 0, 320 ))));
        }
        else
        {
            framer.push( provider.consumeString( provider.consumeIntegralInRange( 0, 320 )));
        }
    }

    framer.reset();
}

function fuzzHttpHeaderParse( provider )
{
    const rawBlock = provider.consumeString( 128 );
    const rawValue = provider.consumeString( 128 );
    const paramName = provider.consumeString( 16 ) || 'boundary';

    parseHeaders( rawBlock );
    parseHeaderValue( rawValue );
    parseHeaderValueParameter( rawValue, paramName );
    parseContentDisposition( rawValue );
    extractMultipartBoundary( rawValue );
    extractMultipartBoundary( `multipart/form-data; ${rawValue}` );
    clearHeaderValueCache();
}

function fuzzClientIp( provider )
{
    const rawIp = provider.consumeString( 48 );
    const rawCidr = provider.consumeString( 48 );
    const xff = provider.consumeString( 96 );

    normalizeIp( rawIp );
    ipInCidr( rawIp, rawCidr );
    compileTrustProxy([ rawCidr, '10.0.0.0/8' ]);

    const req = {
        headers       : { get : ( name ) => ( name === 'x-forwarded-for' ? xff : null ) },
        remoteAddress : provider.pickValue([ '127.0.0.1', '::1', '::ffff:127.0.0.1', rawIp, null ])
    };

    resolveClientIp( req, TRUST_PROXY_LOOPBACK );
    resolveClientIp( req, true );
    resolveClientIp( req, false );
    resolveClientIp( req, [ rawCidr ]);
}

function fuzzCors( provider )
{
    const value = provider.consumeString( 48 );
    const pattern = provider.consumeString( 32 );

    matchWildcard( value, pattern );
    isAllowed( value, pattern );
    isAllowed( value, [ pattern, '*' ]);
    isAllowed( value, provider.consumeBoolean());

    const originRule = provider.pickValue([
        '*',
        true,
        false,
        'https://*.example.com',
        toSafeHeaderAscii( provider.consumeString( 32 )) || 'https://example.com',
        [ 'https://a.example.com', 'https://*.b.example.com' ]
    ]);
    const allowedHeadersRule = provider.pickValue([
        undefined,
        '*',
        true,
        false,
        'Content-Type, X-Custom',
        [ 'Authorization', 'X-Custom' ],
        ( h ) => h.length < 32
    ]);
    const merged = mergeCorsConfigs([
        undefined,
        true,
        {
            origin         : originRule,
            credentials    : provider.consumeBoolean(),
            allowedHeaders : allowedHeadersRule,
            exposedHeaders : [ 'X-Request-Id' ],
            maxAge         : provider.consumeIntegralInRange( 0, 86400 )
        }
    ]);

    const safeOrigin = toSafeHeaderAscii( provider.consumeString( 40 ));
    const safeMethod = provider.pickValue([ 'GET', 'POST', 'PUT', 'DELETE', 'OPTIONS' ]);
    const safeReqMethod = toSafeHeaderAscii( provider.consumeString( 16 ));
    const safeReqHeaders = toSafeHeaderAscii( provider.consumeString( 48 ));

    const fakeReq = {
        method  : safeMethod,
        headers : {
            get : ( name ) =>
            {
                if( name === 'origin' ){ return safeOrigin || null }

                if( name === 'access-control-request-method' ){ return safeReqMethod || null }

                if( name === 'access-control-request-headers' ){ return safeReqHeaders || null }

                return null;
            }
        }
    };

    isPreflight( fakeReq );
    handleCors( fakeReq, merged );
}

function fuzzErrorResponse( provider )
{
    const payload = createFuzzedObject( provider );

    if( payload && typeof payload === 'object' && !Array.isArray( payload ) && !Buffer.isBuffer( payload ) && !( payload instanceof Date ))
    {
        if( provider.consumeBoolean())
        {
            payload.self = payload;
        }
    }

    redactSecrets( payload );

    const err = new ServerError(
        provider.pickValue([ 400, 401, 403, 404, 429, 500, 503 ]),
        provider.consumeString( 48 ),
        payload && typeof payload === 'object' && !Array.isArray( payload ) ? payload : undefined
    );

    httpStatusFromError( err );
    httpStatusFromError( payload );
    clientErrorBody( err, err.status, provider.consumeBoolean());
    errorLogFields( err );
    errorLogFields( payload );
}

const TARGETS =
[
    fuzzQueryAndForm,
    fuzzSecurityAndContentType,
    fuzzRouterAndPath,
    fuzzWebsocketFrames,
    fuzzMultiBuffer,
    fuzzMultipart,
    fuzzNdjsonFramer,
    fuzzHttpHeaderParse,
    fuzzClientIp,
    fuzzCors,
    fuzzErrorResponse
];

module.exports.fuzz = async function( data )
{
    const provider = new FuzzedDataProvider( data );
    const target = TARGETS[provider.consumeIntegralInRange( 0, TARGETS.length - 1 )];

    await target( provider );
};
