import Foundation
import SwiftUI

struct CollectionError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

struct LibraryBook: Decodable, Identifiable {
    let id, title, format: String
    let chars, chunks, omitted: Int
    let enabled: Bool
}

struct BookMatch: Decodable, Identifiable {
    let key: Int
    let title, locator, text: String
    var id: Int { key }
}

struct SavedSticker: Decodable, Identifiable {
    let id, label, ext: String
    let enabled, available: Bool
    let tags: [String]
    let uses: Int

    var title: String { label.isEmpty ? (tags.first ?? "待标注") : label }
}

struct AlbumSettings: Decodable {
    let enabled, collect: Bool
}

struct CollectionReceipt: Decodable {
    let ok: Bool
    let error: String?
    let book: LibraryBook?
    let duplicate: Bool?
    let found, added: Int?
}

private struct CollectionPage<Row: Decodable>: Decodable {
    let items: [Row]
    let settings: AlbumSettings?
    let tags: [String]?
    let busy: Bool?
}

// Preserve batch progress when a live event refreshes the dashboard or the
// user moves to another tab. Only explicit actions replace search results.
@MainActor
final class CollectionStore: ObservableObject {
    @Published var books: [LibraryBook] = []
    @Published var stickers: [SavedSticker] = []
    @Published var results: [BookMatch] = []
    @Published var tags: [String] = []
    @Published var settings = AlbumSettings(enabled: false, collect: false)
    @Published var progress = ""
    @Published var notice = ""
    @Published var error = ""
    @Published var resultsTitle = ""
    @Published var importingElsewhere = false
    @Published var section = 0
    private var hasAlbum = false

    var busy: Bool { !progress.isEmpty }

    private func run(_ label: String, _ work: () async throws -> Void) async {
        guard !busy else { return }
        error = ""
        notice = ""
        progress = label
        defer { progress = "" }
        do { try await work() }
        catch is CancellationError { return }
        catch { self.error = error.localizedDescription }
    }

    private func fetchBooks(_ client: BackendClient) async throws {
        let data = try await client.collectionRequest("books")
        let page = try JSONDecoder().decode(CollectionPage<LibraryBook>.self, from: data)
        books = page.items
        importingElsewhere = page.busy ?? false
        clearSearch()
    }

    private func fetchAlbum(_ client: BackendClient) async throws {
        let data = try await client.collectionRequest("stickers")
        let page = try JSONDecoder().decode(CollectionPage<SavedSticker>.self, from: data)
        stickers = page.items
        if let prefs = page.settings { settings = prefs }
        tags = page.tags ?? []
        hasAlbum = true
    }

    func reload(_ client: BackendClient) async {
        await run("读取本机资料…") {
            do { try await fetchBooks(client) } catch { self.error = error.localizedDescription }
            try await fetchAlbum(client)
        }
    }

    func importBooks(_ files: [URL], client: BackendClient) async {
        await run("准备导入…") {
            var failures: [String] = []
            var imported = 0, duplicates = 0
            for (i, file) in files.enumerated() {
                progress = "正在导入 \(i + 1) / \(files.count)  ·  \(file.lastPathComponent)"
                let scoped = file.startAccessingSecurityScopedResource()
                defer { if scoped { file.stopAccessingSecurityScopedResource() } }
                do {
                    let data = try await client.collectionRequest("books/import", file: file)
                    let result = try JSONDecoder().decode(CollectionReceipt.self, from: data)
                    if result.duplicate == true { duplicates += 1 } else { imported += 1 }
                } catch { failures.append(file.lastPathComponent + "  ·  " + error.localizedDescription) }
            }
            try await fetchBooks(client)
            // A batch started during first appearance may have won the
            // loading lock before the initial album request.
            if !hasAlbum { try await fetchAlbum(client) }
            notice = "新导入 \(imported) 本，跳过 \(duplicates) 本重复资料" + (failures.isEmpty ? "" : "，失败 \(failures.count) 本")
            error = failures.joined(separator: "\n")
        }
    }

    func clearSearch() {
        results = []
        resultsTitle = ""
    }

    func find(_ query: String, book: LibraryBook? = nil, client: BackendClient) async {
        let keyword = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !keyword.isEmpty || book != nil else { return }
        await run("检索书库…") {
            var body = ["action": "search", "query": keyword]
            if let book { body["id"] = book.id }
            let data = try await client.collectionRequest("books", body: body)
            results = try JSONDecoder().decode(CollectionPage<BookMatch>.self, from: data).items
            let scope = book.map { "《\($0.title)》" } ?? "启用的书"
            resultsTitle = keyword.isEmpty ? "预览" + scope : scope + "  ·  " + keyword
        }
    }

    @discardableResult
    func update(_ endpoint: String, _ body: [String: Any], client: BackendClient) async -> Bool {
        guard !busy else { return false }
        let scan = body["action"] as? String == "scan"
        await run(scan ? "核对本机 QQ 表情原件…" : "正在更新…") {
            let data = try await client.collectionRequest(endpoint, body: body)
            let receipt = try JSONDecoder().decode(CollectionReceipt.self, from: data)
            if endpoint == "books" { try await fetchBooks(client) }
            else { try await fetchAlbum(client) }
            if scan { notice = "找到 \(receipt.found ?? 0) 张已核实的表情，新收藏 \(receipt.added ?? 0) 张" }
        }
        return error.isEmpty
    }
}
