// Empty stub aliased in place of cloud @ai-sdk/* packages when building
// Mode 1 (VITE_LOCAL_ONLY=true) so zero cloud SDK bytes enter the bundle.
export const createOpenAI = () => {
  throw new Error('OpenAI cloud provider is disabled in Local-only Victus mode')
}
export const createAnthropic = () => {
  throw new Error('Anthropic cloud provider is disabled in Local-only Victus mode')
}
export const createXai = () => {
  throw new Error('xAI cloud provider is disabled in Local-only Victus mode')
}
export const createMistral = () => {
  throw new Error('Mistral cloud provider is disabled in Local-only Victus mode')
}
export const createGoogleGenerativeAI = () => {
  throw new Error('Google cloud provider is disabled in Local-only Victus mode')
}
export default {}
