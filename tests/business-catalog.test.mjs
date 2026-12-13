import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalogGraphQL, parseCollectionsGraphQL, parseProductGraphQL } from '../lib/Utils/business.js';
import { QueryIds, XWAPaths } from '../lib/Types/Mex.js';

test('catalog MEX query ids match upstream and GraphQL parsers map products', () => {
    assert.equal(QueryIds.CATALOG, '29516483177936279');
    assert.equal(QueryIds.CATALOG_COLLECTIONS, '29398139243143451');
    assert.equal(XWAPaths.xwa_product_catalog_get_product_catalog, 'xwa_product_catalog_get_product_catalog');
    assert.equal(XWAPaths.xwa_product_catalog_get_collections, 'xwa_product_catalog_get_collections');

    const product = parseProductGraphQL({
        id: 'p1',
        name: 'Kopi',
        description: 'Coffee',
        retailer_id: 'shop',
        url: 'https://example.com/p1',
        currency: 'IDR',
        price: '15000',
        is_hidden: 'true',
        status_info: { status: 'approved' },
        media: { images: [{ request_image_url: 'small.jpg', original_image_url: 'large.jpg' }] }
    });
    assert.equal(product.id, 'p1');
    assert.equal(product.imageUrls.original, 'large.jpg');
    assert.equal(product.price, 15000);
    assert.equal(product.isHidden, true);
    assert.equal(product.availability, 'in stock');

    const catalog = parseCatalogGraphQL({
        product_catalog: {
            products: [{ id: 'p1' }],
            paging: { after: 'next-page' }
        }
    });
    assert.equal(catalog.products.length, 1);
    assert.equal(catalog.nextPageCursor, 'next-page');

    const collections = parseCollectionsGraphQL({
        collections: [{
            id: 'c1',
            name: 'Favorites',
            status_info: { status: 'ok', can_appeal: 'true' },
            products: [{ id: 'p1' }]
        }]
    });
    assert.equal(collections.collections[0].name, 'Favorites');
    assert.equal(collections.collections[0].status.canAppeal, true);
    assert.equal(collections.collections[0].products[0].id, 'p1');
});

test('catalog parsers handle empty and missing responses', () => {
    assert.deepEqual(parseCatalogGraphQL(null), { products: [], nextPageCursor: undefined });
    assert.deepEqual(parseCollectionsGraphQL(null), { collections: [] });
});
