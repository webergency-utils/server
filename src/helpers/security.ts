import { SecurityOptions } from '../decorators.js';

const SIZE_UNITS: Record<string, number> = {
  b  : 1,
  kb : 1024,
  mb : 1024 * 1024,
  gb : 1024 * 1024 * 1024
};

const MAX_SIZE_CACHE_ENTRIES = 256;
const MAX_MERGED_PAIR_CACHE_ENTRIES = 256;
const sizeCache = new Map<string, number>();

export function parseSize( size: string | number ): number 
{
    if( typeof size === 'number' )
    {
        if( !Number.isFinite( size ) || size < 0 )
        {
            throw new Error( `Invalid size format: "${size}". Size must be a non-negative finite number.` );
        }

        return Math.floor( size );
    }

    const cached = sizeCache.get( size );

    if( cached !== undefined ) { return cached }

    const match = size.trim().toLowerCase().match( /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)$/ );

    if( !match ) { throw new Error( `Invalid size format: "${size}". Use formats like "2mb", "500kb", "1gb".` ) }

    const bytes = Math.floor( parseFloat( match[1]) * SIZE_UNITS[match[2]]);

    if( sizeCache.size >= MAX_SIZE_CACHE_ENTRIES )
    {
        const oldest = sizeCache.keys().next().value;

        if( oldest !== undefined ){ sizeCache.delete( oldest ) }
    }

    sizeCache.set( size, bytes );

    return bytes;
}

/** RFC-defined `Referrer-Policy` tokens; anything else is dropped rather than emitted. */
const REFERRER_POLICIES = new Set([
    'no-referrer',
    'no-referrer-when-downgrade',
    'origin',
    'origin-when-cross-origin',
    'same-origin',
    'strict-origin',
    'strict-origin-when-cross-origin',
    'unsafe-url'
]);

const CROSS_DOMAIN_POLICIES = new Set([ 'none', 'master-only', 'by-content-type', 'by-ftp-filename', 'all' ]);
const COEP_POLICIES = new Set([ 'require-corp', 'credentialless', 'unsafe-none' ]);
const COOP_POLICIES = new Set([ 'same-origin', 'same-origin-allow-popups', 'unsafe-none' ]);
const CORP_POLICIES = new Set([ 'same-origin', 'same-site', 'cross-origin' ]);
const EMPTY_SECURITY_HEADERS: Record<string, string> = Object.freeze({});

function hasHeaderCtl( value: string ): boolean
{
    return /[\r\n\0]/.test( value );
}

function hasUnsafeHostChars( value: string ): boolean
{
    for( let i = 0; i < value.length; i++ )
    {
        const c = value.charCodeAt( i );

        if(
            c <= 0x20
            || c >= 0x7f
            || c === 0x2f /* / */
            || c === 0x5c /* \ */
            || c === 0x3f /* ? */
            || c === 0x23 /* # */
            || c === 0x40 /* @ */
            || c === 0x2c /* , */
        )
        {
            return true;
        }
    }

    return false;
}

const mergedSecurityPairCache = new WeakMap<object, Map<unknown, SecurityOptions | undefined>>();
const allowedContentTypesCache = new WeakMap<SecurityOptions, Set<string>>();

export interface CompiledAllowedHosts
{
    exact     : Set<string>
    exactPort : Set<string>
    suffixes  : Array<{ root : string, suffix : string, port? : string }>
}

const allowedHostsCache = new WeakMap<SecurityOptions, CompiledAllowedHosts>();

export function getAllowedContentTypesSet( cfg: SecurityOptions ): Set<string> | undefined
{
    if( !cfg.allowedContentTypes || cfg.allowedContentTypes.length === 0 ) { return undefined }

    let set = allowedContentTypesCache.get( cfg );

    if( !set )
    {
        set = new Set( cfg.allowedContentTypes.map( t => t.toLowerCase()));
        allowedContentTypesCache.set( cfg, set );
    }

    return set;
}

export function getCompiledAllowedHosts( cfg: SecurityOptions ): CompiledAllowedHosts | undefined
{
    if( !cfg.allowedHosts || cfg.allowedHosts === true || cfg.allowedHosts.length === 0 )
    {
        return undefined;
    }

    let compiled = allowedHostsCache.get( cfg );

    if( !compiled )
    {
        const exact = new Set<string>();
        const exactPort = new Set<string>();
        const suffixes: Array<{ root : string, suffix : string, port? : string }> = [];

        for( const raw of cfg.allowedHosts )
        {
            const trimmed = raw.trim().toLowerCase();

            if( !trimmed ){ continue }

            if( trimmed.startsWith( '.' ))
            {
                let hostPart = trimmed;
                let port: string | undefined;
                const colonIdx = trimmed.indexOf( ':' );

                if( colonIdx !== -1 )
                {
                    if( trimmed.indexOf( ':', colonIdx + 1 ) !== -1 || !isValidPortRange( trimmed, colonIdx + 1, trimmed.length ))
                    {
                        continue;
                    }

                    hostPart = trimmed.slice( 0, colonIdx );
                    port = String( parseInt( trimmed.slice( colonIdx + 1 ), 10 ));
                }

                const normalized = hostPart.endsWith( '.' ) ? hostPart.slice( 0, -1 ) : hostPart;
                const root = normalized.slice( 1 );

                if( root )
                {
                    suffixes.push({ root, suffix : normalized, port });
                }

                continue;
            }

            if( trimmed.startsWith( '[' ))
            {
                const parsed = parseHostAndPort( trimmed );

                if( !parsed ){ continue }

                if( parsed.port !== undefined )
                {
                    exactPort.add( `${parsed.hostname}:${parsed.port}` );
                }
                else
                {
                    exact.add( parsed.hostname );
                }

                continue;
            }

            const firstColon = trimmed.indexOf( ':' );

            // Bare IPv6 literal (e.g. `::1`, `2001:db8::1`) contains at least two colons.
            if( firstColon !== -1 && trimmed.indexOf( ':', firstColon + 1 ) !== -1 )
            {
                exact.add( trimmed );
                exact.add( `[${trimmed}]` );

                continue;
            }

            const parsed = parseHostAndPort( trimmed );

            if( !parsed ){ continue }

            if( parsed.port !== undefined )
            {
                exactPort.add( `${parsed.hostname}:${parsed.port}` );
            }
            else
            {
                exact.add( parsed.hostname );
            }
        }

        compiled = { exact, exactPort, suffixes };
        allowedHostsCache.set( cfg, compiled );
    }

    return compiled;
}

function isValidPortRange( str: string, start: number, end: number ): boolean
{
    const len = end - start;

    if( len < 1 || len > 5 ){ return false }

    let port = 0;

    for( let i = start; i < end; i++ )
    {
        const code = str.charCodeAt( i ) - 48;

        if( code < 0 || code > 9 ){ return false }

        port = port * 10 + code;
    }

    return port >= 1 && port <= 65535;
}

function parseHostAndPort( hostHeader: string ): { hostname : string, port : string | undefined } | null
{
    const trimmed = hostHeader.trim();

    if( !trimmed || hasUnsafeHostChars( trimmed ))
    {
        return null;
    }

    if( trimmed.startsWith( '[' ))
    {
        const closeIdx = trimmed.indexOf( ']' );

        if( closeIdx <= 1 ){ return null }

        const ipv6Interior = trimmed.slice( 1, closeIdx );

        if( !/^[0-9a-fA-F:.]+$/.test( ipv6Interior ))
        {
            return null;
        }

        let port: string | undefined;

        if( closeIdx + 1 < trimmed.length )
        {
            if( trimmed.charCodeAt( closeIdx + 1 ) !== 58 || !isValidPortRange( trimmed, closeIdx + 2, trimmed.length ))
            {
                return null;
            }

            port = String( parseInt( trimmed.slice( closeIdx + 2 ), 10 ));
        }

        return { hostname : trimmed.slice( 0, closeIdx + 1 ).toLowerCase(), port };
    }

    const firstColon = trimmed.indexOf( ':' );
    let rawHost = trimmed;
    let port: string | undefined;

    if( firstColon !== -1 )
    {
        if( firstColon === 0 || trimmed.indexOf( ':', firstColon + 1 ) !== -1 || !isValidPortRange( trimmed, firstColon + 1, trimmed.length ))
        {
            return null;
        }

        rawHost = trimmed.slice( 0, firstColon );
        port = String( parseInt( trimmed.slice( firstColon + 1 ), 10 ));
    }

    if( rawHost.endsWith( '.' ))
    {
        if( rawHost.length <= 1 || rawHost.endsWith( '..' ))
        {
            return null;
        }

        rawHost = rawHost.slice( 0, -1 );
    }

    return { hostname : rawHost.toLowerCase(), port };
}

export function extractHostname( hostHeader: string ): string | null
{
    return parseHostAndPort( hostHeader )?.hostname ?? null;
}

export function isHostAllowed( hostHeader: string | null, cfg?: SecurityOptions ): boolean
{
    if( !cfg || !cfg.allowedHosts || cfg.allowedHosts === true || cfg.allowedHosts.length === 0 )
    {
        return true;
    }

    if( !hostHeader ){ return false }

    const parsed = parseHostAndPort( hostHeader );

    if( !parsed ){ return false }

    const { hostname, port } = parsed;
    const compiled = getCompiledAllowedHosts( cfg );

    if( !compiled ){ return true }

    if( compiled.exact.has( hostname )){ return true }

    if( port !== undefined && compiled.exactPort.has( `${hostname}:${port}` )){ return true }

    for( const { root, suffix, port : requiredPort } of compiled.suffixes )
    {
        if( requiredPort !== undefined && port !== requiredPort ){ continue }

        if( hostname === root || hostname.endsWith( suffix ))
        {
            return true;
        }
    }

    return false;
}

export function mergeSecurityConfigs( configs: ( SecurityOptions | boolean | undefined )[]): SecurityOptions | undefined 
{
    if( configs.length === 1 && typeof configs[0] === 'object' && configs[0] !== null )
    {
        return configs[0];
    }

    if( configs.length === 2 )
    {
        const [ first, second ] = configs;

        if( second === undefined && typeof first === 'object' && first !== null )
        {
            return first;
        }

        if( first === undefined && typeof second === 'object' && second !== null )
        {
            return second;
        }

        if( typeof first === 'object' && first !== null )
        {
            let inner = mergedSecurityPairCache.get( first );

            if( !inner )
            {
                inner = new Map();
                mergedSecurityPairCache.set( first, inner );
            }

            if( inner.has( second ))
            {
                return inner.get( second );
            }

            const computed = computeMergedSecurityConfigs( configs );

            if( inner.size >= MAX_MERGED_PAIR_CACHE_ENTRIES )
            {
                const oldest = inner.keys().next().value;

                if( oldest !== undefined ){ inner.delete( oldest ) }
            }

            inner.set( second, computed );

            return computed;
        }
    }

    return computeMergedSecurityConfigs( configs );
}

function isPlainOptionObject( val: unknown ): val is Record<string, any>
{
    return typeof val === 'object'
        && val !== null
        && !Array.isArray( val )
        && !( '__raw_code__' in val );
}

export function mergeOptionObjects<T extends Record<string, any>>( base: T | undefined, override: T ): T
{
    if( !base ){ return { ...override } }

    const result: Record<string, any> = { ...base };

    for( const key of Object.keys( override ))
    {
        const val = override[key];

        if( val === undefined )
        {
            result[key] = undefined;
        }
        else if( isPlainOptionObject( val ) && isPlainOptionObject( result[key]))
        {
            result[key] = Object.keys( val ).length === 0
                ? {}
                : mergeOptionObjects( result[key], val );
        }
        else
        {
            result[key] = val;
        }
    }

    return result as T;
}

function computeMergedSecurityConfigs( configs: ( SecurityOptions | boolean | undefined )[]): SecurityOptions | undefined
{
    let merged: SecurityOptions | undefined = undefined;

    for( const config of configs ) 
    {
        if( config === undefined ) { continue }

        if( config === true ) 
        {
            merged = {};
        }
        else if( config === false ) 
        {
            merged = {
                // `0` disables the default body cap; `security: false` opts out of protection wholesale.
                maxBodySize                  : 0,
                allowedHosts                 : true,
                frameguard                   : false,
                noSniff                      : false,
                hsts                         : false,
                downloadOptions              : false,
                permittedCrossDomainPolicies : false,
                referrerPolicy               : false,
                xssFilter                    : false,
                csp                          : false,
                coep                         : false,
                coop                         : false,
                corp                         : false,
                permissionsPolicy            : false
            };
        }
        else if( typeof config === 'object' && config !== null ) 
        {
            if( Object.keys( config ).length === 0 )
            {
                merged = {};
            }
            else
            {
                merged = mergeOptionObjects( merged, config );
            }
        }
    }

    return merged;
}

const securityHeadersCache = new WeakMap<SecurityOptions, Record<string, string>>();
let cachedTrueSecurityHeaders: Record<string, string> | undefined;
let cachedFalseSecurityHeaders: Record<string, string> | undefined;

export function generateSecurityHeaders( config: SecurityOptions | boolean | undefined ): Record<string, string> 
{
    if( config === undefined ) { return EMPTY_SECURITY_HEADERS }

    if( config === true && cachedTrueSecurityHeaders )
    {
        return cachedTrueSecurityHeaders;
    }

    if( config === false && cachedFalseSecurityHeaders )
    {
        return cachedFalseSecurityHeaders;
    }

    if( typeof config === 'object' && config !== null )
    {
        const cached = securityHeadersCache.get( config );

        if( cached )
        {
            return cached;
        }
    }

    const headers: Record<string, string> = {};
  
    const options: SecurityOptions = config === true ? {} : ( config === false ? {
        frameguard                   : false,
        noSniff                      : false,
        hsts                         : false,
        downloadOptions              : false,
        permittedCrossDomainPolicies : false,
        referrerPolicy               : false,
        xssFilter                    : false,
        csp                          : false,
        coep                         : false,
        coop                         : false,
        corp                         : false,
        permissionsPolicy            : false
    } : config );

    const isEnabled = ( prop: keyof SecurityOptions ): boolean => 
    {
        return options[prop] !== false;
    };

    // 1. X-Frame-Options (frameguard)
    if( isEnabled( 'frameguard' )) 
    {
        const val = options.frameguard;

        if( val === undefined || val === true || val === 'sameorigin' ) 
        {
            headers['X-Frame-Options'] = 'SAMEORIGIN';
        }
        else if( val === 'deny' ) 
        {
            headers['X-Frame-Options'] = 'DENY';
        }
        else if( typeof val === 'object' ) 
        {
            const action = typeof val.action === 'string' ? val.action.toLowerCase() : '';

            // ALLOW-FROM is obsolete and incomplete without a domain; only emit valid values.
            if( action === 'deny' || action === 'sameorigin' )
            {
                headers['X-Frame-Options'] = action.toUpperCase();
            }
        }
    }

    // 2. X-Content-Type-Options (noSniff)
    if( isEnabled( 'noSniff' )) 
    {
        headers['X-Content-Type-Options'] = 'nosniff';
    }

    // 3. Strict-Transport-Security (hsts)
    if( isEnabled( 'hsts' )) 
    {
        const val = options.hsts;

        if( val === undefined || val === true ) 
        {
            headers['Strict-Transport-Security'] = 'max-age=15552000; includeSubDomains';
        }
        else if( typeof val === 'object' ) 
        {
            const maxAge = val.maxAge !== undefined ? val.maxAge : 15552000;
            const includeSubDomains = val.includeSubDomains !== false;
            const preload = !!val.preload;
            headers['Strict-Transport-Security'] = `max-age=${maxAge}${includeSubDomains ? '; includeSubDomains' : ''}${preload ? '; preload' : ''}`;
        }
    }

    // 4. X-Download-Options (downloadOptions)
    if( isEnabled( 'downloadOptions' )) 
    {
        headers['X-Download-Options'] = 'noopen';
    }

    // 5. X-Permitted-Cross-Domain-Policies (permittedCrossDomainPolicies)
    if( isEnabled( 'permittedCrossDomainPolicies' )) 
    {
        const val = options.permittedCrossDomainPolicies;

        if( val === undefined || val === true ) 
        {
            headers['X-Permitted-Cross-Domain-Policies'] = 'none';
        }
        else if( typeof val === 'string' && CROSS_DOMAIN_POLICIES.has( val )) 
        {
            headers['X-Permitted-Cross-Domain-Policies'] = val;
        }
    }

    // 6. Referrer-Policy (referrerPolicy)
    if( isEnabled( 'referrerPolicy' )) 
    {
        const val = options.referrerPolicy;

        if( val === undefined || val === true ) 
        {
            headers['Referrer-Policy'] = 'no-referrer';
        }
        else if( typeof val === 'string' && REFERRER_POLICIES.has( val )) 
        {
            headers['Referrer-Policy'] = val;
        }
    }

    // 7. X-XSS-Protection (xssFilter)
    if( isEnabled( 'xssFilter' )) 
    {
        headers['X-XSS-Protection'] = '0';
    }

    // 8. Content-Security-Policy (csp - Disabled by default)
    if( options.csp ) 
    {
        const val = options.csp;

        if( val === true ) 
        {
            headers['Content-Security-Policy'] = "default-src 'self'";
        }
        else if( typeof val === 'string' ) 
        {
            if( !hasHeaderCtl( val ))
            {
                headers['Content-Security-Policy'] = val;
            }
        }
        else if( typeof val === 'object' ) 
        {
            const parts: string[] = [];

            for( const [ directive, sources ] of Object.entries( val )) 
            {
                if( sources === undefined || ( sources as any ) === false || hasHeaderCtl( directive ) || directive.includes( ';' ))
                {
                    continue;
                }

                if( Array.isArray( sources )) 
                {
                    const safeSources = sources.filter( s => typeof s === 'string' && !hasHeaderCtl( s ) && !s.includes( ';' ));

                    if( safeSources.length > 0 || sources.length === 0 )
                    {
                        parts.push( `${directive} ${safeSources.join( ' ' )}`.trim());
                    }
                }
                else if( typeof ( sources as unknown ) === 'string' )
                {
                    const rawSources = sources as unknown as string;

                    if( !hasHeaderCtl( rawSources ) && !rawSources.includes( ';' ))
                    {
                        parts.push( `${directive} ${rawSources}` );
                    }
                }
            }

            if( parts.length > 0 )
            {
                headers['Content-Security-Policy'] = parts.join( '; ' );
            }
        }
    }

    // 9. Cross-Origin-Embedder-Policy (coep - Disabled by default)
    if( options.coep ) 
    {
        if( options.coep === true )
        {
            headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
        }
        else if( typeof options.coep === 'string' && COEP_POLICIES.has( options.coep ))
        {
            headers['Cross-Origin-Embedder-Policy'] = options.coep;
        }
    }

    // 10. Cross-Origin-Opener-Policy (coop - Disabled by default)
    if( options.coop ) 
    {
        if( options.coop === true )
        {
            headers['Cross-Origin-Opener-Policy'] = 'same-origin';
        }
        else if( typeof options.coop === 'string' && COOP_POLICIES.has( options.coop ))
        {
            headers['Cross-Origin-Opener-Policy'] = options.coop;
        }
    }

    // 11. Cross-Origin-Resource-Policy (corp - Disabled by default)
    if( options.corp ) 
    {
        if( options.corp === true )
        {
            headers['Cross-Origin-Resource-Policy'] = 'same-origin';
        }
        else if( typeof options.corp === 'string' && CORP_POLICIES.has( options.corp ))
        {
            headers['Cross-Origin-Resource-Policy'] = options.corp;
        }
    }

    // 12. Permissions-Policy (permissionsPolicy - Disabled by default)
    if( options.permissionsPolicy ) 
    {
        const val = options.permissionsPolicy;

        if( val === true ) 
        {
            // Deny the most commonly abused features.
            headers['Permissions-Policy'] = 'camera=(), microphone=(), geolocation=()';
        }
        else if( typeof val === 'string' ) 
        {
            if( !hasHeaderCtl( val ))
            {
                headers['Permissions-Policy'] = val;
            }
        }
        else if( typeof val === 'object' ) 
        {
            const parts: string[] = [];

            for( const [ feature, allowlist ] of Object.entries( val )) 
            {
                if(
                    allowlist === undefined
                    || ( allowlist as any ) === false
                    || hasHeaderCtl( feature )
                    || /[=,()]/.test( feature )
                )
                {
                    continue;
                }

                const origins = Array.isArray( allowlist ) ? allowlist : [allowlist];
                const safeOrigins: string[] = [];
                let allSafe = true;

                for( let i = 0; i < origins.length; i++ )
                {
                    const raw = origins[i];

                    if( typeof raw !== 'string' || hasHeaderCtl( raw ) || /[,()]/.test( raw ))
                    {
                        allSafe = false;

                        break;
                    }

                    // RFC 8941 Structured Fields: `self` is a bare token, not CSP-quoted `'self'`.
                    safeOrigins.push( raw === "'self'" ? 'self' : raw );
                }

                if( allSafe )
                {
                    parts.push( `${feature}=(${safeOrigins.join( ' ' )})` );
                }
            }

            if( parts.length > 0 ) { headers['Permissions-Policy'] = parts.join( ', ' ) }
        }
    }

    Object.freeze( headers );

    if( config === true )
    {
        cachedTrueSecurityHeaders = headers;
    }
    else if( config === false )
    {
        cachedFalseSecurityHeaders = headers;
    }
    else if( typeof config === 'object' && config !== null )
    {
        securityHeadersCache.set( config, headers );
    }

    return headers;
}
