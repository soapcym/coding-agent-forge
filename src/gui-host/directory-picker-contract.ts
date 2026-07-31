export interface TrustedDirectoryPicker {
  pickDirectory(): Promise<string | undefined>;
}
