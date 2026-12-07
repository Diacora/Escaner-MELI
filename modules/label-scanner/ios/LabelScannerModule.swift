import ExpoModulesCore

public class LabelScannerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("LabelScanner")

    AsyncFunction("recognizeLabelText") { (_ imageUri: String, _ deleteAfterRead: Bool?, promise: Promise) in
      promise.reject("ERR_IOS_UNSUPPORTED", "iOS native OCR module not implemented yet")
    }
  }
}
