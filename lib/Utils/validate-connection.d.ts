import { proto } from '../../WAProto/index.js';
import type { CanonicalRegistration } from './canonical-registration.js';
export function generateLoginNode(userJid: any, config: any): proto.ClientPayload;
export function generateRegistrationNode({ registrationId, signedPreKey, signedIdentityKey }: {
    registrationId: any;
    signedPreKey: any;
    signedIdentityKey: any;
}, config: any): proto.ClientPayload;
export function configureSuccessfulPairing(stanza: any, { advSecretKey, signedIdentityKey, signalIdentities, noiseKey }: {
    advSecretKey: any;
    signedIdentityKey: any;
    signalIdentities: any;
    noiseKey?: {
        public: any;
    };
}): {
    creds: {
        account: proto.ADVSignedDeviceIdentity;
        me: {
            id: any;
            name: any;
            lid: any;
        };
        signalIdentities: any[];
        platform: any;
        registered: boolean;
    };
    reply: {
        tag: string;
        attrs: {
            to: string;
            type: string;
            id: any;
        };
        content: {
            tag: string;
            attrs: {};
            content: {
                tag: string;
                attrs: {
                    'key-index': string;
                };
                content: any;
            }[];
        }[];
    };
    canonical: CanonicalRegistration;
};
export function encodeSignedDeviceIdentity(account: any, includeSignatureKey: any): any;
//# sourceMappingURL=validate-connection.d.ts.map