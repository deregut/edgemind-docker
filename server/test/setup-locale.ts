// The server suites written before English became the default assert zh-TW texts for requests that pick no
// language. Keep them meaningful by falling back to zh-TW here; test/default-locale.test.ts covers the en default.
import { setDefaultLocaleForTests } from "../src/i18n";

setDefaultLocaleForTests("zh-TW");
