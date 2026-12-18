// Language probes and Tree-sitter queries for the code adapter. Grammars come from tree-sitter-wasm.
import { createRequire } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import { Language } from "web-tree-sitter";
import { initializeTreeSitter } from "./tree-sitter-runtime.ts";

const require = createRequire(import.meta.url);
const GRAMMAR_ROOT = join(dirname(require.resolve("tree-sitter-wasm/package.json")), "out");

export type LanguageSpec = {
  id: string;
  extensions?: string[];
  fileNames?: string[];
  /** Folder under tree-sitter-wasm/out when it differs from id. */
  grammar?: string;
  query: string;
};

const ECMASCRIPT_COMMON_QUERY = `
(class_declaration) @class
(class name: (_)) @class
(function_declaration) @function
(generator_function_declaration) @function
(function_expression name: (identifier)) @function
(generator_function name: (identifier)) @function
(method_definition) @method
(variable_declarator value: [(arrow_function) (function_expression)]) @function
(export_statement "default" value: (class !name) @class)
(export_statement "default" value: [(function_expression !name) (generator_function !name) (arrow_function)] @function)
(program (lexical_declaration "const" (variable_declarator name: (identifier)) @constant))
(export_statement declaration: (lexical_declaration "const" (variable_declarator name: (identifier)) @constant))
`;

const JAVASCRIPT_QUERY = `${ECMASCRIPT_COMMON_QUERY}
(field_definition) @field
`;

const TYPESCRIPT_QUERY = `${ECMASCRIPT_COMMON_QUERY}
(abstract_class_declaration) @class
(interface_declaration) @interface
(type_alias_declaration) @type
(enum_declaration) @enum
(module) @module
(internal_module) @module
(function_signature) @function
(method_signature) @method
(abstract_method_signature) @method
(property_signature) @property
(public_field_definition) @field
`;

const C_QUERY = `
(function_definition) @function
(struct_specifier name: (type_identifier)) @struct
(union_specifier name: (type_identifier)) @struct
(enum_specifier name: (type_identifier)) @enum
(type_definition) @type
(preproc_function_def) @macro
(preproc_def) @constant
`;

export const LANGUAGE_SPECS: LanguageSpec[] = [
  {
    id: "typescript",
    extensions: [".ts", ".mts", ".cts"],
    query: TYPESCRIPT_QUERY,
  },
  {
    id: "tsx",
    extensions: [".tsx"],
    query: TYPESCRIPT_QUERY,
  },
  {
    id: "javascript",
    extensions: [".js", ".mjs", ".cjs"],
    query: JAVASCRIPT_QUERY,
  },
  {
    id: "jsx",
    extensions: [".jsx"],
    grammar: "javascript",
    query: JAVASCRIPT_QUERY,
  },
  {
    id: "python",
    extensions: [".py", ".pyi"],
    query: `
(class_definition) @class
(function_definition) @function
(type_alias_statement) @type
(module (expression_statement (assignment left: (identifier)) @constant))
(module (expression_statement (assignment left: [(pattern_list (identifier) @constant) (tuple_pattern (identifier) @constant)])))
(class_definition body: (block (expression_statement (assignment left: (identifier)) @field)))
`,
  },
  {
    id: "rust",
    extensions: [".rs"],
    query: `
(struct_item) @struct
(enum_item) @enum
(union_item) @struct
(type_item) @type
(trait_item) @trait
(associated_type) @type
(impl_item) @implementation
(mod_item) @module
(function_item) @function
(function_signature_item) @method
(macro_definition) @macro
(const_item) @constant
(static_item) @constant
(field_declaration) @field
`,
  },
  {
    id: "go",
    extensions: [".go"],
    query: `
(function_declaration) @function
(method_declaration) @method
(method_elem) @method
(type_spec) @type
(type_alias) @type
(const_spec) @constant
(source_file (var_declaration (var_spec) @constant))
(source_file (var_declaration (var_spec_list (var_spec) @constant)))
(field_declaration) @field
`,
  },
  {
    id: "kotlin",
    extensions: [".kt", ".kts"],
    query: `
(class_declaration) @class
(object_declaration) @object
(companion_object) @object
(function_declaration) @function
(secondary_constructor) @constructor
(property_declaration) @property
(type_alias) @type
`,
  },
  {
    id: "bash",
    extensions: [".sh", ".bash", ".zsh", ".ksh"],
    fileNames: [".bashrc", ".bash_profile", ".zshrc", ".zprofile"],
    query: `
(function_definition) @function
(variable_assignment) @constant
`,
  },
  {
    id: "c",
    extensions: [".c", ".h"],
    query: C_QUERY,
  },
  {
    id: "cpp",
    extensions: [".cc", ".cp", ".cpp", ".cxx", ".c++", ".hh", ".hpp", ".hxx", ".h++", ".ipp", ".tpp", ".ixx", ".cppm"],
    query: `${C_QUERY}
(class_specifier name: (type_identifier)) @class
(namespace_definition) @namespace
(alias_declaration) @type
(concept_definition) @type
`,
  },
  {
    id: "csharp",
    extensions: [".cs", ".csx"],
    grammar: "c_sharp",
    query: `
(namespace_declaration) @namespace
(file_scoped_namespace_declaration) @namespace
(class_declaration) @class
(record_declaration) @class
(struct_declaration) @struct
(interface_declaration) @interface
(enum_declaration) @enum
(delegate_declaration) @type
(constructor_declaration) @constructor
(destructor_declaration) @method
(method_declaration) @method
(operator_declaration) @method
(conversion_operator_declaration) @method
(local_function_statement) @function
(property_declaration) @property
(indexer_declaration) @property
(event_declaration) @property
(event_field_declaration) @property
(field_declaration (variable_declaration (variable_declarator) @field))
`,
  },
  {
    id: "css",
    extensions: [".css"],
    query: `
(rule_set) @selector
(media_statement) @section
(supports_statement) @section
(keyframes_statement) @section
(namespace_statement) @section
`,
  },
  {
    id: "dart",
    extensions: [".dart"],
    query: `
(class_definition) @class
(mixin_declaration) @trait
(extension_declaration) @implementation
(extension_type_declaration) @type
(enum_declaration) @enum
(type_alias) @type
(function_signature) @function
(constructor_signature) @constructor
(factory_constructor_signature) @constructor
(getter_signature) @property
(setter_signature) @property
`,
  },
  {
    id: "elisp",
    extensions: [".el"],
    fileNames: [".emacs"],
    query: `
(function_definition) @function
(macro_definition) @macro
`,
  },
  {
    id: "embedded-template",
    extensions: [".erb", ".ejs"],
    grammar: "embedded_template",
    query: `
(directive) @section
(output_directive) @property
`,
  },
  {
    id: "html",
    extensions: [".html", ".htm", ".xhtml"],
    query: `
(element) @element
(script_element) @element
(style_element) @element
`,
  },
  {
    id: "haskell",
    extensions: [".hs", ".lhs", ".hsc"],
    query: `
(header (module) @module)
(data_type) @type
(newtype) @type
(type_synomym) @type
(type_family) @type
(class) @trait
(instance) @implementation
(signature) @function
(function name: (variable)) @function
(foreign_import) @function
`,
  },
  {
    id: "java",
    extensions: [".java"],
    query: `
(package_declaration) @module
(module_declaration) @module
(class_declaration) @class
(record_declaration) @class
(interface_declaration) @interface
(annotation_type_declaration) @interface
(enum_declaration) @enum
(constructor_declaration) @constructor
(compact_constructor_declaration) @constructor
(method_declaration) @method
(field_declaration declarator: (variable_declarator) @field)
(constant_declaration declarator: (variable_declarator) @field)
`,
  },
  {
    id: "json",
    extensions: [".json", ".jsonl", ".ndjson"],
    query: "(pair) @key",
  },
  {
    id: "julia",
    extensions: [".jl"],
    query: `
(module_definition) @module
(struct_definition) @struct
(function_definition) @function
(macro_definition) @macro
(abstract_definition) @type
(primitive_definition) @type
`,
  },
  {
    id: "lua",
    extensions: [".lua"],
    query: "(function_declaration) @function",
  },
  {
    id: "objective-c",
    extensions: [".m", ".mm"],
    grammar: "objc",
    query: `${C_QUERY}
(class_interface) @interface
(class_implementation) @implementation
(protocol_declaration) @interface
(method_declaration) @method
(method_definition) @method
(property_declaration) @property
`,
  },
  {
    id: "ocaml",
    extensions: [".ml", ".mli"],
    query: `
(module_definition) @module
(module_type_definition) @module
(class_definition) @class
(class_type_definition) @class
(type_definition) @type
(value_definition) @function
(method_definition) @method
(exception_definition) @type
`,
  },
  {
    id: "php",
    extensions: [".php", ".phtml", ".php3", ".php4", ".php5"],
    query: `
(namespace_definition) @namespace
(class_declaration) @class
(interface_declaration) @interface
(trait_declaration) @trait
(enum_declaration) @enum
(function_definition) @function
(method_declaration) @method
(property_declaration) @property
(const_declaration) @constant
`,
  },
  {
    id: "ruby",
    extensions: [".rb", ".rake", ".gemspec"],
    fileNames: ["Gemfile", "Rakefile", "Guardfile", "Podfile", "Vagrantfile"],
    query: `
(module) @module
(class) @class
(singleton_class) @class
(method) @method
(singleton_method) @method
`,
  },
  {
    id: "scala",
    extensions: [".scala", ".sc"],
    query: `
(package_clause) @module
(package_object) @object
(object_definition) @object
(class_definition) @class
(trait_definition) @trait
(type_definition) @type
(function_definition) @function
(function_declaration) @function
`,
  },
  {
    id: "solidity",
    extensions: [".sol"],
    query: `
(contract_declaration) @class
(interface_declaration) @interface
(library_declaration) @module
(struct_declaration) @struct
(enum_declaration) @enum
(function_definition) @function
(constructor_definition) @constructor
(modifier_definition) @method
(event_definition) @property
(error_declaration) @type
(state_variable_declaration) @field
(user_defined_type_definition) @type
`,
  },
  {
    id: "swift",
    extensions: [".swift"],
    query: `
(class_declaration) @class
(protocol_declaration) @interface
(function_declaration) @function
(protocol_function_declaration) @method
(init_declaration) @constructor
(deinit_declaration) @constructor
(property_declaration) @property
(protocol_property_declaration) @property
(typealias_declaration) @type
(associatedtype_declaration) @type
(macro_declaration) @macro
(macro_definition) @macro
`,
  },
  {
    id: "razor",
    extensions: [".razor", ".cshtml"],
    query: `
(razor_page_directive) @section
(razor_model_directive) @section
(razor_inherits_directive) @section
(razor_block) @section
(razor_section) @section
(element) @element
(class_declaration) @class
(record_declaration) @class
(struct_declaration) @struct
(interface_declaration) @interface
(enum_declaration) @enum
(constructor_declaration) @constructor
(method_declaration) @method
(property_declaration) @property
(field_declaration (variable_declaration (variable_declarator) @field))
`,
  },
  {
    id: "toml",
    extensions: [".toml"],
    query: `
(table) @section
(table_array_element) @section
(pair) @key
`,
  },
  {
    id: "tree-sitter-query",
    fileNames: ["highlights.scm", "injections.scm", "locals.scm", "tags.scm", "folds.scm", "indents.scm"],
    grammar: "query",
    query: `
(program (list) @section)
(program (named_node) @section)
(program (anonymous_node) @section)
`,
  },
  {
    id: "regex",
    extensions: [".regex"],
    query: `
(named_capturing_group) @section
(anonymous_capturing_group) @section
(non_capturing_group) @section
(inline_flags_group) @section
`,
  },
  {
    id: "vue",
    extensions: [".vue"],
    query: `
(template_element) @section
(script_element) @section
(style_element) @section
(element) @element
`,
  },
  {
    id: "yaml",
    extensions: [".yaml", ".yml"],
    query: `
(block_mapping_pair) @key
(flow_pair) @key
`,
  },
  {
    id: "zig",
    extensions: [".zig"],
    query: `
(function_declaration) @function
(test_declaration) @function
(variable_declaration [(struct_declaration) (union_declaration)]) @struct
(variable_declaration (enum_declaration)) @enum
(variable_declaration [(opaque_declaration) (error_set_declaration)]) @type
(source_file (variable_declaration ["var" "const"]) @constant)
(struct_declaration (variable_declaration ["var" "const"]) @constant)
(union_declaration (variable_declaration ["var" "const"]) @constant)
(enum_declaration (variable_declaration ["var" "const"]) @constant)
(opaque_declaration (variable_declaration ["var" "const"]) @constant)
(container_field name: (identifier)) @field
`,
  },
];

const languagePromises = new Map<string, Promise<Language>>();

function looksLikeCppHeader(source: string): boolean {
  return /(?:^|\n)\s*(?:namespace\s+\w|template\s*<|class\s+\w|constexpr\b|#include\s*<(?:iostream|vector|string|memory)>)/m.test(source);
}

export function detectLanguage(path: string, source: string): LanguageSpec | undefined {
  const name = basename(path);
  const extension = extname(name).toLowerCase();
  if (extension === ".scm" && /(?:^|\/)queries\//.test(path.replaceAll("\\", "/"))) {
    return LANGUAGE_SPECS.find((spec) => spec.id === "tree-sitter-query");
  }
  if (extension === ".h" && looksLikeCppHeader(source)) return LANGUAGE_SPECS.find((spec) => spec.id === "cpp");
  const direct = LANGUAGE_SPECS.find(
    (candidate) => candidate.extensions?.includes(extension) || candidate.fileNames?.includes(name),
  );
  if (direct) return direct;

  const firstLine = source.split(/\r?\n/, 1)[0] ?? "";
  const shebangs: Array<[RegExp, string]> = [
    [/^#!.*\b(?:ba|z|k)?sh\b/, "bash"],
    [/^#!.*\bpython(?:\d+(?:\.\d+)*)?\b/, "python"],
    [/^#!.*\b(?:node|deno|bun)\b/, "javascript"],
    [/^#!.*\bruby(?:\d+(?:\.\d+)*)?\b/, "ruby"],
    [/^#!.*\blua(?:\d+(?:\.\d+)*)?\b/, "lua"],
  ];
  const match = shebangs.find(([pattern]) => pattern.test(firstLine));
  return match ? LANGUAGE_SPECS.find((spec) => spec.id === match[1]) : undefined;
}

export async function loadShapeLanguage(spec: LanguageSpec): Promise<Language> {
  let pending = languagePromises.get(spec.id);
  if (!pending) {
    pending = (async () => {
      await initializeTreeSitter();
      const grammar = spec.grammar ?? spec.id;
      return Language.load(join(GRAMMAR_ROOT, grammar, `tree-sitter-${grammar}.wasm`));
    })();
    languagePromises.set(spec.id, pending);
  }
  return pending;
}

export function supportedLanguages(): string[] {
  return LANGUAGE_SPECS.map((spec) => spec.id);
}
