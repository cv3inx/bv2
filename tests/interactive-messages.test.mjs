import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildInteractiveMessage,
    getBizNodeForMessage,
    getNativeFlowName
} from '../lib/Utils/interactive-messages.js';
import { generateWAMessageContent, shouldIncludeBizBinaryNode } from '../lib/Utils/messages.js';
import { getInteractiveResponse } from '../lib/Utils/native-flow.js';

const logger = { warn() {} };
const build = (content, options = {}) => generateWAMessageContent(content, { logger, ...options });
const params = button => JSON.parse(button.buttonParamsJson);

test('interactive DSL builds native-flow quick replies and CTAs', async () => {
    const content = await build({
        interactive: {
            header: { title: 'Sizes' },
            body: 'Pick a size',
            footer: 'Shop',
            nativeFlow: {
                buttons: [
                    { type: 'quick_reply', id: 'size_s', text: 'Small' },
                    { type: 'cta_url', text: 'Track', url: 'https://example.com/track/123' },
                    { type: 'cta_call', text: 'Call us', phoneNumber: '+15550100' },
                    { type: 'cta_copy', text: 'Copy code', code: 'SAVE10' }
                ]
            }
        }
    });
    const im = content.interactiveMessage;
    assert.equal(im.header.title, 'Sizes');
    assert.equal(im.header.hasMediaAttachment, false);
    assert.equal(im.body.text, 'Pick a size');
    assert.deepEqual(im.nativeFlowMessage.buttons.map(b => b.name), ['quick_reply', 'cta_url', 'cta_call', 'cta_copy']);
    assert.deepEqual(params(im.nativeFlowMessage.buttons[0]), { display_text: 'Small', id: 'size_s' });
    assert.equal(params(im.nativeFlowMessage.buttons[1]).url, 'https://example.com/track/123');
    assert.equal(params(im.nativeFlowMessage.buttons[2]).phone_number, '+15550100');
    assert.equal(params(im.nativeFlowMessage.buttons[3]).copy_code, 'SAVE10');
    assert.equal(shouldIncludeBizBinaryNode(content), true);
});

test('interactive DSL validates single_select rows and unknown flows', async () => {
    const content = await build({
        interactive: {
            body: 'Menu',
            nativeFlow: {
                buttons: [
                    {
                        type: 'single_select',
                        title: 'Open menu',
                        sections: [{ title: 'Drinks', rows: [{ id: 'tea', title: 'Tea', description: 'Black tea' }] }]
                    },
                    { name: 'review_and_pay', params: { total: 1000 } }
                ]
            }
        }
    });
    const buttons = content.interactiveMessage.nativeFlowMessage.buttons;
    assert.equal(buttons[0].name, 'single_select');
    assert.deepEqual(params(buttons[0]).sections[0].rows[0], {
        header: '', title: 'Tea', description: 'Black tea', id: 'tea'
    });
    assert.equal(buttons[1].name, 'review_and_pay');
    assert.deepEqual(params(buttons[1]), { total: 1000 });
    await assert.rejects(
        build({ interactive: { body: 'x', nativeFlow: { buttons: [{ type: 'single_select', title: 'x', sections: [{ title: 'x', rows: [] }] }] } } }),
        /at least one row/
    );
    await assert.rejects(build({ interactive: { body: 'x' } }), /exactly one/);
});

test('interactive DSL builds carousels, buttons, lists and templates', async () => {
    const prepareMedia = async media => media.video
        ? { videoMessage: { url: 'video', mimetype: 'video/mp4' } }
        : { imageMessage: { url: 'image', mimetype: 'image/jpeg' } };
    const im = await buildInteractiveMessage({
        body: 'Our picks',
        carousel: {
            cards: [{
                header: { image: { url: './a.jpg' } },
                body: 'Blue mug',
                buttons: [{ type: 'quick_reply', id: 'mug_blue', text: 'I want this' }]
            }]
        }
    }, prepareMedia);
    assert.equal(im.carouselMessage.cards[0].header.imageMessage.url, 'image');
    assert.equal(im.carouselMessage.cards[0].nativeFlowMessage.buttons[0].name, 'quick_reply');
    assert.equal(getBizNodeForMessage({ interactiveMessage: im }).tag, 'biz');
    assert.equal(shouldIncludeBizBinaryNode({ interactiveMessage: im }), true);
    await assert.rejects(
        buildInteractiveMessage({ carousel: { cards: [{ header: { title: 'no media' }, buttons: [] }] } }, prepareMedia),
        /image or video header/
    );

    const buttons = await build({ replyButtons: { body: 'Continue?', buttons: [{ id: 'yes', text: 'Yes' }] } });
    assert.equal(buttons.buttonsMessage.contentText, 'Continue?');
    assert.equal(buttons.buttonsMessage.buttons[0].buttonId, 'yes');
    assert.equal(shouldIncludeBizBinaryNode(buttons), true);
    await assert.rejects(build({ replyButtons: { body: 'x', buttons: [] } }), /must not be empty/);

    const list = await build({
        list: {
            title: 'Menu',
            body: 'Choose',
            buttonText: 'Open',
            sections: [{ title: 'Hot', rows: [{ id: 'tea', title: 'Tea' }] }]
        }
    });
    assert.equal(list.listMessage.title, 'Menu');
    assert.equal(list.listMessage.sections[0].rows[0].rowId, 'tea');
    assert.equal(shouldIncludeBizBinaryNode(list), true);

    const template = await build({
        template: {
            body: 'Tomorrow',
            buttons: [
                { type: 'quick_reply', id: 'confirm', text: 'Confirm' },
                { type: 'url', text: 'Reschedule', url: 'https://example.com' },
                { type: 'call', text: 'Call', phoneNumber: '+15550100' }
            ]
        }
    });
    assert.equal(template.templateMessage.hydratedTemplate.hydratedButtons[1].urlButton.url, 'https://example.com');
    assert.equal(template.templateMessage.hydratedTemplate.hydratedButtons[2].callButton.phoneNumber, '+15550100');
    assert.equal(shouldIncludeBizBinaryNode(template), true);

    const response = await build({ nativeFlowResponse: { name: 'galaxy_message', params: { flow_token: 'abc' }, body: 'Sent' } });
    assert.equal(response.interactiveResponseMessage.nativeFlowResponseMessage.name, 'galaxy_message');
    assert.deepEqual(JSON.parse(response.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson), { flow_token: 'abc' });
});

test('list replies and interactive response parsing keep the elaina shapes', async () => {
    const listReply = await build({ listReply: { title: 'Tea', singleSelectReply: { selectedRowId: 'tea' } } });
    assert.equal(listReply.listResponseMessage.singleSelectReply.selectedRowId, 'tea');
    assert.equal(getNativeFlowName({ interactiveMessage: { nativeFlowMessage: { buttons: [{ name: 'cta_url' }] } } }), 'cta_url');
    const response = getInteractiveResponse({
        message: {
            interactiveResponseMessage: {
                body: { text: 'Sent' },
                nativeFlowResponseMessage: { name: 'galaxy_message', paramsJson: '{"id":"abc"}', version: 1 }
            }
        }
    });
    assert.equal(response.type, 'native_flow');
    assert.equal(response.id, 'abc');
    assert.deepEqual(response.params, { id: 'abc' });
});