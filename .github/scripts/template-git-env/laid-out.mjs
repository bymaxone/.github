// The template tests that read the repository they sit in, so they cannot run from the templates directory. Each is
// mapped to the test file that lays a repository out around it and runs it there. Paths are from the repository root.
export const LAID_OUT = {
  '.github/script-templates/git-env-isolation/git-env-isolation.test.mjs':
    '.github/scripts/git-env-isolation/git-env-isolation.test.mjs',
  '.github/script-templates/check-mutation-directives/check-mutation-directives.test.mjs':
    '.github/scripts/mutation-directives/mutation-directives.test.mjs'
}
