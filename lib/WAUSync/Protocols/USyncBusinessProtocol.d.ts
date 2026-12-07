export class USyncBusinessProtocol {
    constructor(profileVersion?: string | null);
    name: string;
    profileVersion: string | null;
    getQueryElement(): any;
    getUserElement(user: any): any;
    parser(node: any): any;
}
