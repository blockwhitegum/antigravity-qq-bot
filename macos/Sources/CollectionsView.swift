import AppKit
import SwiftUI
import UniformTypeIdentifiers

private struct Removal: Identifiable {
    let id, title, endpoint: String
    var message: String {
        endpoint == "books" ? "删除书库中的正文和索引。原文件与历史聊天会保留。" :
            "移除后，她不会再用这张表情。保留内容指纹，避免以后重复收藏。"
    }
}

struct CollectionsWorkspaceView: View {
    @ObservedObject var client: BackendClient
    @ObservedObject var store: CollectionStore
    @State private var search = ""
    @State private var filter = ""
    @State private var editing: SavedSticker?
    @State private var renaming: LibraryBook?
    @State private var title = ""
    @State private var removal: Removal?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Picker("共享资料", selection: $store.section) {
                    Text("书库  \(store.books.count)").tag(0)
                    Text("表情  \(store.stickers.count)").tag(1)
                }
                .labelsHidden().pickerStyle(.segmented).frame(width: 224)
                Spacer()
                Label("所有白名单群与私聊共用", systemImage: "person.2")
                    .font(.system(size: 12)).foregroundStyle(AuroraTheme.textMuted)
                Button { Task { await store.reload(client) } } label: { Label("刷新", systemImage: "arrow.clockwise") }
                    .buttonStyle(GlassSecondaryButtonStyle()).disabled(store.busy)
            }

            if store.busy {
                HStack {
                    ProgressView().controlSize(.small)
                    Text(store.progress).lineLimit(1)
                }.font(.callout).foregroundStyle(AuroraTheme.accentCyan)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !store.notice.isEmpty {
                        Label(store.notice, systemImage: "checkmark.circle").foregroundStyle(AuroraTheme.accentTeal)
                    }
                    if !store.error.isEmpty {
                        Text(store.error).textSelection(.enabled).foregroundStyle(AuroraTheme.accentRose)
                    }
                    if store.section == 0 { library } else { album }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 16)
                .disabled(store.busy)
            }
        }
        .padding(20)
        .task { await store.reload(client) }
        .sheet(item: $editing) { sticker in
            StickerEditor(client: client, store: store, sticker: sticker)
        }
        .alert("修改书名", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("书名", text: $title)
            Button("取消", role: .cancel) {}
            Button("保存") {
                if let book = renaming { update("books", ["action": "edit", "id": book.id, "title": title]) }
            }
        } message: { Text("她引用这本书时会使用这个名字。") }
        .alert(item: $removal) { target in
            Alert(title: Text("移除“\(target.title)”？"), message: Text(target.message),
                  primaryButton: .destructive(Text("移除")) {
                      update(target.endpoint, ["action": "remove", "id": target.id])
                  }, secondaryButton: .cancel(Text("取消")))
        }
    }

    private func update(_ endpoint: String, _ body: [String: Any]) {
        Task { await store.update(endpoint, body, client: client) }
    }

    private func selectFiles() {
        let panel = NSOpenPanel()
        panel.title = "导入书籍或资料"
        panel.prompt = "导入"
        panel.message = "请只选择可共享的内容。书名默认取自文件名，专业问答时会引用相关片段。"
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.allowedContentTypes = ["txt", "md", "markdown", "epub", "docx", "pdf"].compactMap { UTType(filenameExtension: $0) }
        if panel.runModal() == .OK {
            let files = panel.urls
            Task { await store.importBooks(files, client: client) }
        }
    }

    private var library: some View {
        Group {
            GlassCard {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 12) {
                        Image(systemName: "books.vertical.fill").font(.system(size: 26)).foregroundStyle(AuroraTheme.accentTeal)
                        VStack(alignment: .leading, spacing: 5) {
                            Text("专业书库").font(.title3.bold())
                            Text("PDF · EPUB · DOCX · TXT · Markdown    每本最多 64 MB")
                                .foregroundStyle(AuroraTheme.textMuted).font(.callout)
                        }
                        Spacer()
                        Button(action: selectFiles) { Label("导入书籍", systemImage: "plus") }
                            .buttonStyle(AuroraPrimaryButtonStyle()).disabled(store.importingElsewhere)
                    }
                    if store.importingElsewhere {
                        Text("另一个窗口正在导入，完成后请刷新。").foregroundStyle(AuroraTheme.accentAmber)
                    }
                    Text("书名默认取自文件名。正文在本机建立索引，答题时只给模型相关片段，不写入成员画像。扫描件请先做 OCR。")
                        .font(.callout).foregroundStyle(AuroraTheme.textMuted).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 10) {
                        Image(systemName: "magnifyingglass").foregroundStyle(AuroraTheme.textMuted)
                        TextField("输入专业术语，查看来源和原文片段", text: $search)
                            .textFieldStyle(.plain).onSubmit { find() }
                        if !search.isEmpty {
                            Button { search = ""; store.clearSearch() } label: { Image(systemName: "xmark.circle.fill") }
                                .buttonStyle(.plain).foregroundStyle(AuroraTheme.textMuted).help("清空")
                        }
                        Button("检索", action: find).buttonStyle(GlassSecondaryButtonStyle())
                            .disabled(search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    .padding(8).background(AuroraTheme.innerFill, in: RoundedRectangle(cornerRadius: 10))
                }
            }
            if !store.resultsTitle.isEmpty { matches }
            if store.books.isEmpty {
                empty("book.closed", "还没有导入书籍", "点击「导入书籍」可一次选择多本书。")
            } else {
                GlassCard {
                    VStack(spacing: 0) {
                        ForEach(store.books) { book in
                            if book.id != store.books.first?.id { Divider().padding(.vertical, 12) }
                            bookRow(book)
                        }
                    }
                }
            }
        }
    }

    private func find() {
        let keyword = search
        Task { await store.find(keyword, client: client) }
    }

    private func bookRow(_ book: LibraryBook) -> some View {
        HStack(spacing: 12) {
            TagBadge(text: book.format.uppercased(), color: book.enabled ? AuroraTheme.accentCyan : AuroraTheme.textMuted)
            VStack(alignment: .leading, spacing: 4) {
                Text(book.title).font(.headline).lineLimit(2).help(book.title)
                Text("\(book.chars) 字  ·  \(book.chunks) 个片段" + (book.enabled ? "" : "  ·  已停用"))
                    .foregroundStyle(AuroraTheme.textMuted).font(.callout)
                if book.omitted > 0 {
                    Text("已跳过 \(book.omitted) 个无正文的页面或章节").foregroundStyle(AuroraTheme.accentAmber).font(.caption)
                }
            }
            Spacer()
            Button(search.isEmpty ? "预览" : "搜这本") {
                let keyword = search
                Task { await store.find(keyword, book: book, client: client) }
            }.buttonStyle(GlassSecondaryButtonStyle())
            Toggle("用于回答", isOn: Binding(get: { book.enabled }, set: { value in
                update("books", ["action": "edit", "id": book.id, "enabled": value])
            })).toggleStyle(.switch).controlSize(.small)
            Menu {
                Button("修改书名") { title = book.title; renaming = book }
                Button("移除书籍", role: .destructive) { removal = Removal(id: book.id, title: book.title, endpoint: "books") }
            } label: { Image(systemName: "ellipsis.circle").font(.title3) }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("更多操作")
        }
    }

    private var matches: some View {
        GlassCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(store.resultsTitle).font(.headline).lineLimit(1)
                    Spacer()
                    Button("收起") { store.clearSearch() }.buttonStyle(.plain).foregroundStyle(AuroraTheme.accentCyan)
                }
                if store.results.isEmpty {
                    Text("没有匹配的片段，试试更具体的术语。").foregroundStyle(AuroraTheme.textMuted)
                }
                ForEach(store.results) { result in
                    VStack(alignment: .leading, spacing: 6) {
                        Text("《\(result.title)》  \(result.locator)").font(.callout.bold()).foregroundStyle(AuroraTheme.accentTeal)
                        Text(result.text).lineSpacing(4).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private var filteredStickers: [SavedSticker] {
        store.stickers.filter { filter.isEmpty || ($0.title + " " + $0.tags.joined(separator: " ")).localizedCaseInsensitiveContains(filter) }
    }

    private var album: some View {
        Group {
            GlassCard {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 20) {
                        Toggle("自动收藏", isOn: Binding(get: { store.settings.collect }, set: {
                            update("stickers", ["action": "settings", "collect": $0])
                        }))
                        Toggle("允许她发表情", isOn: Binding(get: { store.settings.enabled }, set: {
                            update("stickers", ["action": "settings", "enabled": $0])
                        }))
                        Spacer()
                        Button { update("stickers", ["action": "scan"]) } label: {
                            Label("从历史记录收藏", systemImage: "clock.arrow.circlepath")
                        }.buttonStyle(GlassSecondaryButtonStyle())
                    }.toggleStyle(.switch).controlSize(.small)
                    Text("只收 QQ 标明且能核对原件的表情。她看过后可以标注意思，未标注的不会发。点开图片可改名、选择标签或停用。")
                        .foregroundStyle(AuroraTheme.textMuted).font(.callout).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        TextField("按名字或反应筛选", text: $filter).textFieldStyle(.roundedBorder).frame(maxWidth: 260)
                        Spacer()
                        Text("\(store.stickers.filter { $0.tags.isEmpty }.count) 张待标注  ·  共 \(store.stickers.count) / 120 张")
                            .font(.callout).foregroundStyle(AuroraTheme.textMuted)
                    }
                }
            }
            if filteredStickers.isEmpty {
                empty("face.smiling", filter.isEmpty ? "还没有收藏的表情" : "没有匹配的表情",
                      filter.isEmpty ? "可以从已有聊天中查找能核对原件的表情。" : "换个名字或标签试试。")
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 158, maximum: 214), spacing: 14)], spacing: 14) {
                    ForEach(filteredStickers) { item in
                        Button { editing = item } label: {
                            GlassCard(padding: 12, cornerRadius: 14) {
                                VStack(alignment: .leading, spacing: 8) {
                                    StickerPreview(client: client, id: item.id)
                                        .frame(maxWidth: .infinity).frame(height: 105)
                                        .background(AuroraTheme.innerFill, in: RoundedRectangle(cornerRadius: 10))
                                    HStack {
                                        Text(item.title).font(.headline).lineLimit(1)
                                        Spacer()
                                        if !item.available || !item.enabled {
                                            TagBadge(text: item.available ? "停用" : "不可用", color: AuroraTheme.accentAmber)
                                        }
                                    }
                                    Text(item.tags.isEmpty ? "点击添加标签" : item.tags.joined(separator: " · "))
                                        .foregroundStyle(AuroraTheme.textMuted).font(.caption).lineLimit(1)
                                }
                            }
                        }.buttonStyle(.plain).help("预览与管理")
                        .contextMenu {
                            Button("移除表情", role: .destructive) {
                                removal = Removal(id: item.id, title: item.title, endpoint: "stickers")
                            }
                        }
                    }
                }
            }
        }
    }

    private func empty(_ symbol: String, _ title: String, _ detail: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: symbol).font(.system(size: 28)).foregroundStyle(AuroraTheme.accentCyan)
            Text(title).font(.headline)
            Text(detail).font(.callout).foregroundStyle(AuroraTheme.textMuted)
        }.frame(maxWidth: .infinity).padding(.vertical, 48)
    }
}
