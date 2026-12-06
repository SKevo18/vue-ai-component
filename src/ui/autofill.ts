/**
 * attributes that keep browsers and password managers (1Password, LastPass, Bitwarden, Dashlane) from filling an input
 * or offering to save it. Bind them with `v-bind="NO_AUTOFILL"`.
 */
export const NO_AUTOFILL = {
  autocomplete: "off",
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
  "data-form-type": "other",
} as const;
