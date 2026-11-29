declare module "ltx" {
  export class Element {
    name: string;
    attrs: Record<string, string | undefined>;
    children: Array<Element | string>;
    /** Local name, without a namespace prefix. */
    getName(): string;
    /** Namespace the element is in, resolved through its ancestors. */
    getNS(): string | undefined;
    getText(): string;
    toString(): string;
  }
  export function parse(xml: string): Element;
}
