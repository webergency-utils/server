import { ServerError } from '../errors.js';
import { toStreamOrBinaryBody } from '../helpers/response-body.js';
import type { Reviver } from '../helpers/reviver.js';
import type { HasherInput, BodyHashOptions } from '../helpers/body-hash.js';

export type { Reviver };
export type { HasherInput, BodyHashOptions, BodyHashEncoding, HasherInstance, HasherConstructor, HasherFactory } from '../helpers/body-hash.js';

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'WS' | 'HEAD' | 'OPTIONS' | 'ALL' | 'RPC';

export interface ServerWebSocket {
    send( data: string | ArrayBuffer | Buffer ): void
    close( code?: number, reason?: string ): void
    on( event: 'message' | 'close' | 'error', callback: Function ): void
    off( event: 'message' | 'close' | 'error', callback: Function ): void
    readonly headers : Headers
    readonly query   : Record<string, string>
    readonly params  : Record<string, string>
}

export type ValidationMode = 'strict' | 'relaxed' | 'strip';
export type ValidationErrorFormat = 'default' | 'flat' | 'zod' | 'standard';

export interface PeerCertSubject {
    C?            : string
    ST?           : string
    L?            : string
    O?            : string
    OU?           : string
    CN?           : string
    [key: string] : any
}

export interface PeerCert {
    subject : PeerCertSubject
    issuer  : PeerCertSubject
    valid: {
        from : Date
        to   : Date
    }
    fingerprint     : string
    fingerprint256? : string
    serialNumber    : string
    serial          : string // Alias for serialNumber
    authorized?     : boolean
}

export interface ParamMetadata {
    source       : 'Param' | 'Body' | 'RawBody' | 'BodyHash' | 'Query' | 'Header' | 'Headers' | 'Request' | 'Response' | 'Ip' | 'Url' | 'Hostname' | 'Path' | 'Context' | 'Inject' | 'WebSocket' | 'Peer' | 'Cookies' | 'Cookie' | 'File' | 'Files'
    name?        : string
    validator?   : string | Validator
    parser?      : string | Parser
    parserQuery? : string | Parser
    mode?        : ValidationMode
    /** `?` / `| undefined` — missing wire value is `undefined`, not a parse of `undefined`. */
    optional?    : boolean
    hasher?      : HasherInput
    hashOptions? : BodyHashOptions
}

export interface GuardMetadata {
    type      : 'class' | 'method'
    name      : string
    resolvers : any[]
    params    : ParamMetadata[]
    isAsync   : boolean
}

export interface EndpointMetadata {
    controller            : string
    methodName            : string
    httpMethod            : Method
    path                  : string
    params                : ParamMetadata[]
    guards                : GuardMetadata[]
    interceptors          : string[]
    middlewares?          : string[]
    cors?                 : any
    security?             : any
    /** Merged class + method `@File` config (runtime merges ServerOptions / Module). */
    files?                : any
    /** Baked class + method `@Reviver` (`null` opts out of Module / Server). */
    reviver?              : Reviver | null
    meta                  : Record<string, any>
    /** High-priority SEO route group (`@Seo`). */
    seo?                  : boolean
    /** Forward-only route; not reachable from external HTTP (`@Internal`). */
    internal?             : boolean
    returnTypeValidator?  : string | Validator
    returnTypeSerializer? : string | Serializer
    returnTypeMode?       : 'strict' | 'relaxed' | 'strip'
}

/**
 * Internal rewrite descriptor returned from `@Seo` handlers or passed to `ServerResponse.forward`.
 * Re-dispatched by HTTP method + path (public ∪ internal routers; SEO skipped).
 */
export type SeoForward =
    {
        method : string
        path   : string
        query? : Record<string, string>
        body?  : Record<string, unknown>
    };

const SEO_FALLTHROUGH_BRAND = Symbol.for( 'webergency.server.SeoFallthrough' );
const FORWARD_INTENT_BRAND = Symbol.for( 'webergency.server.ForwardIntent' );
const SERVER_RESPONSE_BRAND = Symbol.for( 'webergency.server.ServerResponse' );

/** Thrown (control flow) when an `@Seo` handler returns void / undefined. */
export class SeoFallthrough extends Error
{
    readonly [SEO_FALLTHROUGH_BRAND] = true;

    constructor()
    {
        super( 'SEO_FALLTHROUGH' );
        this.name = 'SeoFallthrough';
    }

    static [Symbol.hasInstance]( instance: unknown ): boolean
    {
        if( this !== SeoFallthrough )
        {
            return Function.prototype[Symbol.hasInstance].call( this, instance );
        }

        return Boolean( instance && typeof instance === 'object' && ( instance as any )[SEO_FALLTHROUGH_BRAND] === true );
    }
}

/** Thrown (control flow) when a handler requests an internal forward. */
export class ForwardIntent extends Error
{
    readonly [FORWARD_INTENT_BRAND] = true;
    public readonly target : SeoForward;

    constructor( target: SeoForward )
    {
        super( 'FORWARD' );
        this.name = 'ForwardIntent';
        this.target = target;
    }

    static [Symbol.hasInstance]( instance: unknown ): boolean
    {
        if( this !== ForwardIntent )
        {
            return Function.prototype[Symbol.hasInstance].call( this, instance );
        }

        return Boolean( instance && typeof instance === 'object' && ( instance as any )[FORWARD_INTENT_BRAND] === true );
    }
}

export function isSeoForward( value: unknown ): value is SeoForward
{
    if( !value || typeof value !== 'object' ){ return false }

    const v = value as Record<string, unknown>;

    if( typeof v.method !== 'string' || typeof v.path !== 'string' ){ return false }

    if( v.query !== undefined && ( typeof v.query !== 'object' || v.query === null || Array.isArray( v.query ))){ return false }

    if( v.body !== undefined && ( typeof v.body !== 'object' || v.body === null || Array.isArray( v.body ))){ return false }

    return true;
}

export type Validator = ( v: any, path: string, ctx: any ) => any;
export type Parser = ( input: any, path?: string ) => any;
export type Serializer = ( v: any ) => string;

export interface LogContext {
    type          : 'server_start' | 'server_shutdown' | 'registration' | 'request_start' | 'request_end' | 'error'
    port?         : number
    runtime?      : string
    reason?       : string
    method?       : string
    path?         : string
    url?          : string
    status?       : number
    duration?     : number
    controller?   : string
    action?       : string
    requestId?    : string
    error?        : Error
    [key: string] : any
}

export interface Logger {
    info( message: any, context?: LogContext ): void
    warn( message: any, context?: LogContext ): void
    error( message: any, context?: LogContext ): void
    debug?( message: any, context?: LogContext ): void
}

export type EndpointRequest = import( './server-request.js' ).ServerRequest;

/** Body accepted by `ServerResponse.stream` / endpoint returns that pipe to the client. */
export type StreamableBody = BodyInit | NodeJS.ReadableStream | null;

export interface CookieOptions
{
    maxAge?   : number
    expires?  : Date
    path?     : string
    domain?   : string
    secure?   : boolean
    httpOnly? : boolean
    sameSite? : 'Strict' | 'Lax' | 'None' | 'strict' | 'lax' | 'none'
}

/** Fetch `Response` throws `TypeError` if given a non-null body with a null-body status (1xx, 204, 205, 304). */
export function isNullBodyStatus( status: number ): boolean
{
    return status === 204 || status === 205 || status === 304 || ( status >= 100 && status < 200 );
}

/**
 * Internal side-table storing an already-materialized string / Uint8Array / null payload for
 * framework-built `Response`s so `NodeAdapter` can write `res.end(directBody)` in one call
 * without materializing a Web `ReadableStream` + `Readable.fromWeb().pipe()`.
 */
const DIRECT_RESPONSE_BODIES_KEY = Symbol.for( 'webergency.server.directResponseBodies' );
const directResponseBodies: WeakMap<Response, string | Uint8Array | null> = (
    ( globalThis as any )[DIRECT_RESPONSE_BODIES_KEY]
    ?? (( globalThis as any )[DIRECT_RESPONSE_BODIES_KEY] = new WeakMap<Response, string | Uint8Array | null>())
);

export function tagDirectResponse( response: Response, directBody: string | Uint8Array | null ): Response
{
    directResponseBodies.set( response, directBody );

    return response;
}

export function hasDirectResponseBody( response: Response ): boolean
{
    return directResponseBodies.has( response );
}

export function getDirectResponseBody( response: Response ): string | Uint8Array | null | undefined
{
    return directResponseBodies.get( response );
}

/**
 * Sealed response facade for middleware and `@Response`.
 * Headers and status are merged onto the final Fetch `Response` after the handler returns.
 * Not a Fetch `Response`. Chainable setters return `this`.
 */
export class ServerResponse
{
    readonly [SERVER_RESPONSE_BRAND] = true;
    #status = 200;

    static [Symbol.hasInstance]( instance: unknown ): boolean
    {
        if( this !== ServerResponse )
        {
            return Function.prototype[Symbol.hasInstance].call( this, instance );
        }

        return Boolean( instance && typeof instance === 'object' && ( instance as any )[SERVER_RESPONSE_BRAND] === true );
    }
    #statusSet = false;
    #headersSet = false;
    #statusText?     : string;
    #body?           : StreamableBody;
    #bodySet = false;
    #pendingForward? : SeoForward;
    readonly #headers = new Headers();

    public status(): number;
    public status( code: number, statusText?: string ): this;
    public status( code?: number, statusText?: string ): number | this
    {
        if( code === undefined )
        {
            return this.#status;
        }

        this.#status = code;
        this.#statusSet = true;

        if( statusText !== undefined )
        {
            this.#statusText = statusText;
        }

        return this;
    }

    public get statusSet(): boolean
    {
        return this.#statusSet;
    }

    public get headersSet(): boolean
    {
        return this.#headersSet;
    }

    public get pendingForward(): SeoForward | undefined
    {
        return this.#pendingForward;
    }

    public get bodySet(): boolean
    {
        return this.#bodySet;
    }

    public header( name: string, value: string ): this
    {
        this.#headers.set( name, value );
        this.#headersSet = true;

        return this;
    }

    public hasHeader( name: string ): boolean
    {
        return this.#headers.has( name );
    }

    public headers( init: Record<string, string> ): this
    {
        for( const [ name, value ] of Object.entries( init ))
        {
            this.#headers.set( name, value );
            this.#headersSet = true;
        }

        return this;
    }

    /**
     * Set a cookie. Pass `''`, `null`, or `undefined` as `value` to clear it (Max-Age=0).
     */
    public cookie( name: string, value?: string | null, options?: CookieOptions ): this
    {
        this.#headersSet = true;

        if( value === '' || value == null )
        {
            this.#headers.append( 'Set-Cookie', serializeCookie( name, '', {
                ...options,
                maxAge  : 0,
                expires : new Date( 0 )
            }));
        }
        else
        {
            this.#headers.append( 'Set-Cookie', serializeCookie( name, value, options ));
        }

        return this;
    }

    /**
     * Attach a response body to pipe to the client (bytes, blob, Web `ReadableStream`,
     * or Node `Readable` / `fs.ReadStream`). Node streams are bridged with backpressure —
     * not loaded fully into memory. Returning this `ServerResponse` finalizes that body.
     */
    public stream( body: StreamableBody ): this
    {
        this.#body = body;
        this.#bodySet = true;

        return this;
    }

    public redirect( code: number, url: string ): this
    {
        return this.status( code ).header( 'Location', url );
    }

    /**
     * Request an in-process rewrite to another endpoint (`method` + `path`).
     * Does not send a client `Location`. Stashes intent; return this bag (or let the
     * request-scoped bag carry it) so the framework re-dispatches after the handler.
     */
    public forward( target: SeoForward ): this
    {
        this.#pendingForward = target;

        return this;
    }

    /**
     * Build the Fetch `Response` for this facade.
     * Used when the handler returns a `ServerResponse` (handler owns the response; no JSON serialization).
     */
    public toResponse(): Response
    {
        let body: BodyInit | null = null;

        if( this.#bodySet && !isNullBodyStatus( this.#status ))
        {
            if( this.#body == null )
            {
                body = null;
            }
            else
            {
                body = toStreamOrBinaryBody( this.#body ) ?? ( this.#body as BodyInit );
            }
        }

        const out = new Response( body, {
            status     : this.#status,
            statusText : this.#statusText ?? '',
            headers    : this.#headers
        });

        if( body === null || typeof body === 'string' || body instanceof Uint8Array )
        {
            tagDirectResponse( out, body );
        }

        return out;
    }

    #copyHeadersTo( target: Headers ): void
    {
        let hasSetCookie = false;

        for( const [ key, value ] of this.#headers.entries())
        {
            if( key.toLowerCase() === 'set-cookie' )
            {
                hasSetCookie = true;
                continue;
            }

            target.set( key, value );
        }

        if( !hasSetCookie ){ return }

        const cookies = typeof this.#headers.getSetCookie === 'function'
            ? this.#headers.getSetCookie()
            : ( this.#headers.get( 'set-cookie' ) ? [ this.#headers.get( 'set-cookie' )! ] : []);

        for( const cookie of cookies )
        {
            target.append( 'Set-Cookie', cookie );
        }
    }

    /** Merge this bag onto a Fetch Response (headers always; status when explicitly set). */
    public applyTo( response: Response ): Response
    {
        if( !this.#statusSet && !this.#headersSet )
        {
            return response;
        }

        if( this.#statusSet )
        {
            const headers = new Headers( response.headers );

            if( this.#headersSet )
            {
                this.#copyHeadersTo( headers );
            }

            if( isNullBodyStatus( this.#status ))
            {
                return tagDirectResponse( new Response( null, {
                    status     : this.#status,
                    statusText : this.#statusText ?? response.statusText,
                    headers
                }), null );
            }

            if( hasDirectResponseBody( response ))
            {
                const direct = getDirectResponseBody( response ) ?? null;

                return tagDirectResponse( new Response( direct as BodyInit | null, {
                    status     : this.#status,
                    statusText : this.#statusText ?? response.statusText,
                    headers
                }), direct );
            }

            return new Response( response.body, {
                status     : this.#status,
                statusText : this.#statusText ?? response.statusText,
                headers
            });
        }

        try
        {
            this.#copyHeadersTo( response.headers );

            return response;
        }
        catch( err )
        {
            // Responses built with Response.redirect() / Response.error() carry immutable Headers;
            // clone into a fresh Response instead of throwing TypeError.
            if( err instanceof TypeError )
            {
                const headers = new Headers( response.headers );
                this.#copyHeadersTo( headers );

                return new Response( isNullBodyStatus( response.status ) ? null : response.body, {
                    status     : response.status,
                    statusText : response.statusText,
                    headers
                });
            }

            throw err;
        }
    }
}

/** @deprecated Use `ServerResponse`. */
export const ResponseBag = ServerResponse;
export type ResponseBag = ServerResponse;

export type EndpointResponse = ServerResponse;

function assertSafeCookieAttribute( value: string, attrName: string ): void
{
    for( let i = 0; i < value.length; i++ )
    {
        const c = value.charCodeAt( i );

        if( c <= 0x1f || c === 0x7f || c === 0x3b /* ; */ )
        {
            throw new Error( `Invalid cookie ${attrName} attribute value` );
        }
    }
}

export function serializeCookie( name: string, value: string, options?: CookieOptions ): string
{
    let out = `${encodeURIComponent( name )}=${encodeURIComponent( value )}`;

    if( !options ){ return out }

    if( options.maxAge !== undefined && Number.isFinite( options.maxAge ))
    {
        out += `; Max-Age=${Math.floor( options.maxAge )}`;
    }

    if( options.expires && !Number.isNaN( options.expires.getTime()))
    {
        out += `; Expires=${options.expires.toUTCString()}`;
    }

    if( options.path )
    {
        assertSafeCookieAttribute( options.path, 'Path' );
        out += `; Path=${options.path}`;
    }

    if( options.domain )
    {
        assertSafeCookieAttribute( options.domain, 'Domain' );
        out += `; Domain=${options.domain}`;
    }

    if( options.secure )
    {
        out += '; Secure';
    }

    if( options.httpOnly )
    {
        out += '; HttpOnly';
    }

    if( options.sameSite )
    {
        const site = options.sameSite;
        const normalized = site === 'strict' || site === 'Strict' ? 'Strict'
            : site === 'lax' || site === 'Lax' ? 'Lax'
                : 'None';
        out += `; SameSite=${normalized}`;
    }

    return out;
}

export interface Middleware 
{
    use?( request: EndpointRequest, response: EndpointResponse ): Promise<void> | void
    useCallback?( request: EndpointRequest, response: EndpointResponse, next: ( error?: ServerError ) => Promise<void> | void ): Promise<void> | void
}

export type MiddlewareClass = 
    | ( new ( ...args: any[]) => { use( request: EndpointRequest, response: EndpointResponse ): Promise<void> | void, useCallback? : never })
    | ( new ( ...args: any[]) => { useCallback( request: EndpointRequest, response: EndpointResponse, next: ( error?: ServerError ) => Promise<void> | void ): Promise<void> | void, use? : never });


