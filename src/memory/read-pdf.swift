// Native, offline text layer only. Never execute actions or open documents.
import Foundation
import PDFKit

func finish(_ result: [String: Any]) -> Never {
    let output = try! JSONSerialization.data(withJSONObject: result)
    FileHandle.standardOutput.write(output)
    exit(0)
}

guard let doc = PDFDocument(data: FileHandle.standardInput.readDataToEndOfFile()) else {
    finish(["error": "invalid"])
}
if doc.isLocked { finish(["error": "locked"]) }
if doc.pageCount > 4000 { finish(["error": "large"]) }
var sections = [[String]]()
var size = 0
for i in 0..<doc.pageCount {
    autoreleasepool {
        guard let text = doc.page(at: i)?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else { return }
        size += text.utf16.count
        if size > 6_000_000 { finish(["error": "large"]) }
        sections.append(["第 \(i + 1) 页", text])
    }
}
finish(["sections": sections, "omitted": doc.pageCount - sections.count])
