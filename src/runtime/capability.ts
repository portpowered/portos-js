/**
 * A capability message ready for `PortOS.control` (upsertMessageRequest): the header names the interface
 * (namespace and version) and the message; body is the typed payload.
 */
export type CapabilityMessage<N extends string = string, B = unknown> = {
  header: { namespace: string; name: N; version: string };
  body: B;
};

/** Builds a capability message; generated builders such as `power.turnOff()` call it. */
export function message<N extends string, B>(namespace: string, name: N, version: string, body: B): CapabilityMessage<N, B> {
  return { header: { namespace, name, version }, body };
}

/** The part of an endpoint attribute state the decoders read. */
export interface AttributeLike {
  namespace: string;
  name: string;
  value?: unknown;
  version?: string;
}

/** Something holding attribute states: an endpoint read with `expand: ['interfaces.attributes']`, or the array itself. */
export type AttributeSource =
  | { readonly attributes?: readonly AttributeLike[] | null | undefined }
  | readonly AttributeLike[]
  | null
  | undefined;

/**
 * A typed capability attribute. Values are not validated at runtime: an unknown enum value or
 * extra field passes through unchanged.
 */
export interface CapabilityAttribute<T> {
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
  /** Types an attribute value payload. */
  decode(value: unknown): T;
  /** Finds this attribute's state in source. */
  find(source: AttributeSource): AttributeLike | undefined;
  /** Finds this attribute in source and returns its typed value, or undefined when absent. */
  read(source: AttributeSource): T | undefined;
}

/** Describes a capability attribute; generated as `power.ATTRIBUTES.power`. */
export function attribute<T>(namespace: string, name: string, version: string): CapabilityAttribute<T> {
  const find = (source: AttributeSource): AttributeLike | undefined => {
    const list = Array.isArray(source)
      ? (source as readonly AttributeLike[])
      : ((source as { attributes?: readonly AttributeLike[] | null } | null | undefined)?.attributes ?? []);
    return list.find((a) => a.namespace === namespace && a.name === name);
  };
  return {
    namespace,
    name,
    version,
    decode: (value: unknown) => value as T,
    find,
    read: (source) => {
      const state = find(source);
      return state === undefined || state.value === undefined ? undefined : (state.value as T);
    },
  };
}
