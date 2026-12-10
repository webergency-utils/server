import { Router } from '../src/core/router.js';
import { EndpointMetadata, Method } from '../src/core/types.js';
import { createBench, report } from './support.js';

/** Even values only — the fixture alternates static and parametric paths. */
const SIZES = [10, 100, 1000];

interface Fixture {
    router    : Router
    staticHit : string
    paramHit  : string
    miss      : string
}

function endpoint(
    httpMethod: Method,
    path: string,
    methodName: string,
    extra: Partial<EndpointMetadata> = {}
): EndpointMetadata
{
    return {
        controller   : 'BenchController',
        methodName,
        httpMethod,
        path,
        params       : [],
        guards       : [],
        interceptors : [],
        middlewares  : [],
        meta         : {},
        ...extra
    } as EndpointMetadata;
}

/** Fixed-width segments keep every literal length equal, so specificity ties fall back on registration order. */
function segment( index: number ): string
{
    return `resource-${String( index ).padStart( 4, '0' )}`;
}

function fixture( size: number ): Fixture
{
    const router = new Router();

    for( let i = 0; i < size; i++ )
    {
        const path = i % 2 === 0 ? `/api/v1/${segment( i )}/list` : `/api/v1/${segment( i )}/:id/detail`;

        router.add( endpoint( 'GET', path, `handler${i}` ));
    }
    router.compile();

    // The last registered pair sorts last in the parametric bucket, which is the worst case for its linear scan.
    return {
        router,
        staticHit : `/api/v1/${segment( size - 2 )}/list`,
        paramHit  : `/api/v1/${segment( size - 1 )}/7/detail`,
        miss      : '/api/v1/unregistered/path'
    };
}

function featureRouterFixture(): Router
{
    const router = new Router();

    for( let i = 0; i < 50; i++ )
    {
        router.add( endpoint( 'GET', `/api/v1/${segment( i )}/list`, `bgStatic${i}` ));
        router.add( endpoint( 'GET', `/api/v1/${segment( i )}/:id`, `bgParam${i}` ));
    }

    router.add( endpoint( 'GET', '/api/v1/items', 'listItems' ));
    router.add( endpoint( 'POST', '/api/v1/items', 'createItem' ));
    router.add( endpoint( 'GET', '/api/v1/items/:id', 'getItem' ));
    router.add( endpoint( 'PUT', '/api/v1/items/:id', 'updateItem' ));
    router.add( endpoint( 'GET', '/files/*rest', 'serveFiles' ));
    router.add( endpoint( 'ALL', '/healthcheck', 'healthcheck' ));
    router.add( endpoint( 'ALL', '/hooks/:provider', 'webhook' ));
    router.compile();

    return router;
}

function seoRouterFixture(): Router
{
    const seoRouter = new Router();

    for( let i = 0; i < 50; i++ )
    {
        seoRouter.add( endpoint( 'GET', `/landing/${segment( i )}`, `landing${i}`, { seo : true }));
    }

    seoRouter.add( endpoint( 'GET', '/blog/featured', 'featuredBlog', { seo : true }));
    seoRouter.add( endpoint( 'GET', '/blog/:slug', 'blogPost', { seo : true }));
    seoRouter.add( endpoint( 'GET', '/p/:slug', 'productPage', { seo : true }));
    seoRouter.add( endpoint( 'GET', '/*path', 'seoCatchAll', { seo : true }));
    seoRouter.compile();

    return seoRouter;
}

export async function routerSuite(): Promise<void>
{
    for( const size of SIZES )
    {
        const { router, staticHit, paramHit, miss } = fixture( size );
        const bench = createBench();

        bench
            .add( 'lookup static hit', () => router.lookup( 'GET', staticHit ))
            .add( 'lookup parametric hit', () => router.lookup( 'GET', paramHit ))
            .add( 'lookup miss', () => router.lookup( 'GET', miss ));

        await report( `Routing (${size} registered routes)`, bench );
    }

    const featureRouter = featureRouterFixture();
    const seoRouter = seoRouterFixture();

    const wildcardPath = '/files/2026/docs/specs/readme.md';
    const allStaticPath = '/healthcheck';
    const allParamPath = '/hooks/stripe';
    const methodNotAllowedStatic = '/api/v1/items';
    const methodNotAllowedParam = '/api/v1/items/42';
    const seoLayeredPath = '/blog/featured';
    const seoCatchAllPath = '/products/chairs/ergonomic-pro';

    // Sanity-check fixtures once so every benchmark measures the intended code path.
    if( !featureRouter.lookup( 'GET', wildcardPath ).match ){ throw new Error( 'Wildcard route fixture missed' ) }

    if( !featureRouter.lookup( 'PATCH', allStaticPath ).match ){ throw new Error( 'ALL static fixture missed' ) }

    if( !featureRouter.lookup( 'POST', allParamPath ).match ){ throw new Error( 'ALL parametric fixture missed' ) }

    if( featureRouter.lookup( 'DELETE', methodNotAllowedStatic ).allowed.length === 0 )
    {
        throw new Error( '405 static fixture did not produce Allow methods' );
    }

    if( featureRouter.lookup( 'DELETE', methodNotAllowedParam ).allowed.length === 0 )
    {
        throw new Error( '405 parametric fixture did not produce Allow methods' );
    }

    if( seoRouter.matchAll( 'GET', seoLayeredPath ).length < 3 )
    {
        throw new Error( 'SEO layered fixture expected >= 3 matches' );
    }

    const featureBench = createBench();

    featureBench
        .add( 'lookup wildcard (*rest)', () => featureRouter.lookup( 'GET', wildcardPath ))
        .add( 'lookup ALL static', () => featureRouter.lookup( 'PATCH', allStaticPath ))
        .add( 'lookup ALL parametric', () => featureRouter.lookup( 'POST', allParamPath ))
        .add( 'lookup 405 (static Allow)', () => featureRouter.lookup( 'DELETE', methodNotAllowedStatic ).allowed )
        .add( 'lookup 405 (parametric Allow)', () => featureRouter.lookup( 'DELETE', methodNotAllowedParam ).allowed )
        .add( 'SEO matchAll (layered hit)', () => seoRouter.matchAll( 'GET', seoLayeredPath ))
        .add( 'SEO matchAll (catch-all hit)', () => seoRouter.matchAll( 'GET', seoCatchAllPath ));

    await report( 'Routing features (wildcard, ALL, 405, SEO)', featureBench );
}
