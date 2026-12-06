/**
 * attributes that keep browsers and password managers (1Password, LastPass, Bitwarden, Dashlane) from filling an input
 * or offering to save it. Bind them with `v-bind="NO_AUTOFILL"`.
 */
export declare const NO_AUTOFILL: {
    readonly autocomplete: "off";
    readonly "data-1p-ignore": "";
    readonly "data-lpignore": "true";
    readonly "data-bwignore": "";
    readonly "data-form-type": "other";
};
