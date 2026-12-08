package dev.clusty.app.ui.home

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.clusty.app.AppModel
import dev.clusty.app.Screen
import dev.clusty.app.net.ConnectionState
import dev.clusty.app.protocol.AgentProvider
import dev.clusty.app.protocol.ClaudeStatus
import dev.clusty.app.protocol.TabGroup
import dev.clusty.app.protocol.TermTab
import dev.clusty.app.protocol.Tree
import dev.clusty.app.ui.Chip
import dev.clusty.app.ui.Clr
import dev.clusty.app.ui.ClustyMascot
import dev.clusty.app.ui.Mood
import dev.clusty.app.ui.abbreviatedPath

/** One block of the home list: a top-level group, a nested sub-group or the ungrouped tabs. */
data class Section(val group: TabGroup?, val tabs: List<TermTab>, val depth: Int, val hiddenByParent: Boolean)

/**
 * Groups in tree order, each followed by its sub-groups (one level deep, PLAN "Nested groups").
 * A sub-group whose parent is missing shows as top-level. Ungrouped tabs come last.
 */
fun sections(tree: Tree, collapsed: Set<String>): List<Section> {
    val byId = tree.tabs.associateBy { it.id }
    val groupIds = tree.groups.map { it.id }.toSet()
    fun tabsOf(g: TabGroup): List<TermTab> {
        val listed = g.tabIds.mapNotNull { byId[it] }
        val extra = tree.tabs.filter { it.groupId == g.id && it.id !in g.tabIds }
        return (listed + extra).sortedBy { it.index }
    }
    val out = ArrayList<Section>()
    val tops = tree.groups.filter { it.parentId == null || it.parentId !in groupIds }
    for (g in tops) {
        out += Section(g, tabsOf(g), 0, false)
        for (sub in tree.groups.filter { it.parentId == g.id }) out += Section(sub, tabsOf(sub), 1, g.id in collapsed)
    }
    val grouped = tree.groups.flatMap { tabsOf(it) }.map { it.id }.toSet()
    val loose = tree.tabs.filter { it.id !in grouped }.sortedBy { it.index }
    if (loose.isNotEmpty()) out += Section(null, loose, 0, false)
    return out
}

/** Tabs whose agent waits for an answer, most urgent first. */
fun needsYou(tree: Tree): List<TermTab> = tree.tabs.filter { it.claude?.state == ClaudeStatus.Waiting }

@Composable
fun HomeScreen(model: AppModel) {
    var collapsed by rememberSaveable { mutableStateOf(setOf<String>()) }
    val tree = model.tree
    val state = model.connection
    // The open sheet or dialog. Ids, not objects, so a tree update never shows stale names.
    var movingId by remember { mutableStateOf<String?>(null) }
    var renamingId by remember { mutableStateOf<String?>(null) }
    var editor by remember { mutableStateOf<GroupEditor?>(null) }
    var deletingId by remember { mutableStateOf<String?>(null) }
    var nestingId by remember { mutableStateOf<String?>(null) }
    val tabById = { id: String? -> tree.tabs.firstOrNull { it.id == id } }
    val groupById = { id: String? -> tree.groups.firstOrNull { it.id == id } }

    LaunchedEffect(state) {
        if (state == ConnectionState.NeedsUnlock) model.unlockAndConnect()
    }

    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        Header(model)
        StatusBanner(model)
        val secs = remember(tree, collapsed) { sections(tree, collapsed) }
        val waiting = remember(tree) { needsYou(tree) }
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp)) {
            if (model.approvals.isNotEmpty() || waiting.isNotEmpty()) {
                item { SectionLabel("NEEDS YOU", Clr.warn) }
                items(model.approvals.toList(), key = { "ap-" + it.approvalId }) { ap ->
                    NeedsYouRow("Approval: ${ap.summary}", "Tap to review on this phone") { model.reviewApproval(ap) }
                }
                items(waiting, key = { "w-" + it.id }) { tab ->
                    NeedsYouRow(tab.displayTitle, tab.claude?.detail ?: "Waiting for an answer") { model.openTab(tab) }
                }
            }
            if (tree.tabs.isEmpty() && state == ConnectionState.Online) {
                item { EmptyState() }
            }
            for (sec in secs) {
                if (sec.hiddenByParent) continue
                val gid = sec.group?.id
                item(key = "g-" + (gid ?: "loose")) {
                    GroupHeader(
                        sec,
                        collapsed = gid != null && gid in collapsed,
                        parent = groupById(sec.group?.parentId),
                        canNestSomewhere = sec.group != null && nestTargets(tree, sec.group, model.features).isNotEmpty(),
                        online = state == ConnectionState.Online,
                        onToggle = { if (gid != null) collapsed = if (gid in collapsed) collapsed - gid else collapsed + gid },
                        onNewTab = { model.newTab(claude = false, groupId = gid) },
                        onNewClaude = { model.newTab(claude = true, groupId = gid) },
                        onEdit = { sec.group?.let { editor = GroupEditor.Edit(it) } },
                        onNest = { nestingId = gid },
                        onUnnest = { if (gid != null) model.nestGroup(gid, null) },
                        onDelete = { deletingId = gid },
                    )
                }
                if (gid == null || gid !in collapsed) {
                    items(sec.tabs, key = { "t-" + (gid ?: "") + it.id }) { tab ->
                        TabRow(model, tab, sec.depth, onMove = { movingId = tab.id }, onRename = { renamingId = tab.id })
                    }
                }
            }
        }
        BottomBar(model, onNewGroup = { editor = GroupEditor.Create() })
    }

    tabById(movingId)?.let { tab ->
        MoveToGroupSheet(
            tree, tab,
            onDismiss = { movingId = null },
            onMove = { gid -> movingId = null; if (gid != tab.groupId) model.moveTab(tab.id, gid) },
            onNewGroup = { movingId = null; editor = GroupEditor.Create(listOf(tab.id)) },
        )
    }
    tabById(renamingId)?.let { tab ->
        RenameTabDialog(tab, onDismiss = { renamingId = null }) { title -> renamingId = null; model.renameTab(tab.id, title) }
    }
    editor?.let { mode ->
        GroupEditorDialog(
            mode,
            emptyGroupNote = model.machineInfo?.backend == "iterm2",
            onDismiss = { editor = null },
        ) { name, color ->
            editor = null
            when (mode) {
                is GroupEditor.Create -> model.createGroup(name, color, mode.tabIds)
                is GroupEditor.Edit -> model.editGroup(mode.group, name, color)
            }
        }
    }
    groupById(nestingId)?.let { g ->
        NestGroupSheet(g, nestTargets(tree, g, model.features), onDismiss = { nestingId = null }) { parent ->
            nestingId = null
            model.nestGroup(g.id, parent)
        }
    }
    groupById(deletingId)?.let { g ->
        AlertDialog(
            onDismissRequest = { deletingId = null },
            title = { Text("Delete group “${g.name}”?") },
            text = { Text("Its tabs stay open, they just become ungrouped.") },
            confirmButton = { TextButton(onClick = { deletingId = null; model.deleteGroup(g.id) }) { Text("Delete group", color = Clr.danger) } },
            dismissButton = { TextButton(onClick = { deletingId = null }) { Text("Cancel") } },
            containerColor = Clr.surfaceHi,
        )
    }
}

@Composable
private fun Header(model: AppModel) {
    val mood = when (model.connection) {
        ConnectionState.Online -> if (needsYou(model.tree).isNotEmpty() || model.approvals.isNotEmpty()) Mood.Surprised else Mood.Calm
        is ConnectionState.Connecting, ConnectionState.Authenticating -> Mood.Thinking
        is ConnectionState.Offline, ConnectionState.Idle, ConnectionState.NeedsUnlock -> Mood.Sleepy
        is ConnectionState.Rejected -> Mood.Angry
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        ClustyMascot(mood, 48.dp, float = false)
        Spacer(Modifier.width(6.dp))
        Column(Modifier.weight(1f)) {
            Text(model.machineName, color = Clr.text, fontSize = 20.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically) {
                val c = when (model.connection) {
                    ConnectionState.Online -> Clr.ok
                    is ConnectionState.Offline, is ConnectionState.Rejected -> Clr.danger
                    else -> Clr.warn
                }
                Box(Modifier.size(8.dp).clip(CircleShape).background(c))
                Spacer(Modifier.width(6.dp))
                Text(model.connection.label, color = Clr.dim, fontSize = 13.sp)
                if (model.isDemo) {
                    Spacer(Modifier.width(8.dp))
                    Chip("Demo", Clr.sky)
                }
            }
        }
        TextButton(onClick = { model.screen = Screen.Settings }) { Text("Settings", color = Clr.sky) }
    }
}

@Composable
private fun StatusBanner(model: AppModel) {
    val s = model.connection
    val (text, action, onAction) = when (s) {
        ConnectionState.NeedsUnlock -> Triple("Unlock Clusty to connect to ${model.machineName}.", "Unlock", model::unlockAndConnect)
        is ConnectionState.Offline -> Triple("${model.machineName} stopped answering. ${s.reason}", "Retry", { model.onResume() })
        is ConnectionState.Rejected -> Triple(s.reason, "Pair again", model::addMachine)
        else -> return
    }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).clip(RoundedCornerShape(16.dp))
            .background(Clr.surface).border(1.dp, Clr.hairline, RoundedCornerShape(16.dp)).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, color = Clr.text, fontSize = 14.sp, modifier = Modifier.weight(1f))
        TextButton(onClick = onAction) { Text(action, color = Clr.sky, fontWeight = FontWeight.SemiBold) }
    }
}

@Composable
private fun SectionLabel(text: String, color: Color = Clr.dim) {
    Text(text, color = color, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 16.dp, bottom = 6.dp, start = 4.dp))
}

@Composable
private fun NeedsYouRow(title: String, detail: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 3.dp).clip(RoundedCornerShape(14.dp))
            .background(Clr.warn.copy(alpha = 0.10f)).border(1.dp, Clr.warn.copy(alpha = 0.35f), RoundedCornerShape(14.dp))
            .clickable(onClick = onClick).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("✋", fontSize = 18.sp)
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(title, color = Clr.text, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(detail, color = Clr.dim, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Text("Answer", color = Clr.warn, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
    }
}

/**
 * A group's header: tap to collapse, long-press or "⋯" for the group menu (the iOS GroupHeader menu),
 * "+" for a new tab in the group. "Other tabs" has no menu.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun GroupHeader(
    sec: Section,
    collapsed: Boolean,
    parent: TabGroup?,
    canNestSomewhere: Boolean,
    online: Boolean,
    onToggle: () -> Unit,
    onNewTab: () -> Unit,
    onNewClaude: () -> Unit,
    onEdit: () -> Unit,
    onNest: () -> Unit,
    onUnnest: () -> Unit,
    onDelete: () -> Unit,
) {
    val g = sec.group
    var menu by remember { mutableStateOf(false) }
    Box(Modifier.padding(top = if (sec.depth == 0) 16.dp else 8.dp, bottom = 4.dp, start = (sec.depth * 18).dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier.weight(1f).clip(RoundedCornerShape(10.dp))
                    .combinedClickable(enabled = g != null, onClick = onToggle, onLongClick = { if (online) menu = true })
                    .padding(vertical = 4.dp, horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (g != null) {
                    Box(Modifier.size(10.dp).clip(CircleShape).background(Clr.hex(g.safeColor)))
                    Spacer(Modifier.width(8.dp))
                }
                Text(
                    if (sec.depth > 0) "↳ " + (g?.name ?: "") else (g?.name ?: "Other tabs"),
                    color = Clr.text, fontWeight = FontWeight.Bold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Spacer(Modifier.width(8.dp))
                Text("${sec.tabs.size}", color = Clr.dim, fontSize = 13.sp)
                if (g != null) {
                    Spacer(Modifier.width(6.dp))
                    Text(if (collapsed) "▸" else "▾", color = Clr.dim)
                }
                Spacer(Modifier.weight(1f))
            }
            if (g != null && online) {
                HeaderButton("+", "New tab in ${g.name}", Clr.hex(g.safeColor), onNewTab)
                HeaderButton("⋯", "${g.name} options", Clr.dim) { menu = true }
            }
        }
        if (g != null) {
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(text = { Text("New tab here") }, onClick = { menu = false; onNewTab() })
                DropdownMenuItem(text = { Text("New Claude here") }, onClick = { menu = false; onNewClaude() })
                DropdownMenuItem(text = { Text("Rename or recolor") }, onClick = { menu = false; onEdit() })
                if (canNestSomewhere) {
                    DropdownMenuItem(text = { Text(if (parent == null) "Nest in group…" else "Move to group…") }, onClick = { menu = false; onNest() })
                }
                if (parent != null) {
                    DropdownMenuItem(text = { Text("Move out of ${parent.name}") }, onClick = { menu = false; onUnnest() })
                }
                HorizontalDivider(color = Clr.hairline)
                DropdownMenuItem(text = { Text("Delete group", color = Clr.danger) }, onClick = { menu = false; onDelete() })
            }
        }
    }
}

@Composable
private fun HeaderButton(glyph: String, label: String, color: Color, onClick: () -> Unit) {
    Box(
        Modifier.size(40.dp).clip(CircleShape).clickable(onClick = onClick).semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Text(glyph, color = color, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TabRow(model: AppModel, tab: TermTab, depth: Int, onMove: () -> Unit, onRename: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    var confirmClose by remember { mutableStateOf(false) }
    val s = tab.primary
    val status = tab.claude?.state
    val provider = tab.agentSession?.agentProvider
    Box(Modifier.padding(start = (depth * 18).dp)) {
        Row(
            Modifier.fillMaxWidth().padding(vertical = 3.dp).clip(RoundedCornerShape(14.dp)).background(Clr.surface)
                .combinedClickable(onClick = { model.openTab(tab) }, onLongClick = { menu = true }).padding(horizontal = 14.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(tab.displayTitle, color = Clr.text, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val sub = listOfNotNull(
                    // Only on a machine with tabs from several terminals: why a move can be refused.
                    terminalLabel(model.tree, tab),
                    s?.cwd?.abbreviatedPath()?.takeIf { it.isNotEmpty() },
                    if (tab.sessions.size > 1) "${tab.sessions.size} panes" else null,
                ).joinToString(" · ")
                if (sub.isNotEmpty()) Text(sub, color = Clr.dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Spacer(Modifier.width(8.dp))
            if (provider != null) {
                Chip(AgentProvider.label(provider), Clr.hex(AgentProvider.colorHex(provider)), bold = false)
                Spacer(Modifier.width(6.dp))
            }
            when {
                status != null -> Chip(status.label, Clr.status(status))
                s?.kind == "shell" -> Chip("shell", Clr.dim, bold = false)
                s?.job != null && provider == null -> Chip(s.job.take(14), Clr.dim, bold = false)
            }
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text("Open") }, onClick = { menu = false; model.openTab(tab) })
            if (tab.canShowOnComputer) {
                DropdownMenuItem(text = { Text("Show on ${model.machineName}") }, onClick = { menu = false; model.showOnComputer(tab) })
            }
            DropdownMenuItem(text = { Text("Rename") }, onClick = { menu = false; onRename() })
            DropdownMenuItem(text = { Text("Move to group") }, onClick = { menu = false; onMove() })
            if (s != null && s.kind == "shell") {
                DropdownMenuItem(text = { Text("Start Claude here") }, onClick = { menu = false; model.startClaude(s.id) })
            }
            HorizontalDivider(color = Clr.hairline)
            DropdownMenuItem(text = { Text("Close tab", color = Clr.danger) }, onClick = { menu = false; confirmClose = true })
        }
    }
    if (confirmClose) {
        AlertDialog(
            onDismissRequest = { confirmClose = false },
            title = { Text("Close “${tab.displayTitle}”?") },
            text = { Text("The tab and anything running in it are closed on ${model.machineName}.") },
            confirmButton = { TextButton(onClick = { confirmClose = false; model.closeTab(tab.id) }) { Text("Close tab", color = Clr.danger) } },
            dismissButton = { TextButton(onClick = { confirmClose = false }) { Text("Cancel") } },
            containerColor = Clr.surfaceHi,
        )
    }
}

@Composable
private fun EmptyState() {
    Column(Modifier.fillMaxWidth().padding(top = 40.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        ClustyMascot(Mood.Sleepy, 110.dp)
        Text("No terminals open", color = Clr.text, fontWeight = FontWeight.SemiBold)
        Text("Open a tab below or on your computer.", color = Clr.dim, fontSize = 14.sp)
        Text(
            buildAnnotatedString {
                append("Agents started in Ghostty or other terminals show up after ")
                withStyle(SpanStyle(fontFamily = FontFamily.Monospace, color = Clr.text)) { append("clusty setup") }
                append(".")
            },
            color = Clr.dim, fontSize = 13.sp, textAlign = TextAlign.Center,
            modifier = Modifier.padding(horizontal = 24.dp, vertical = 10.dp),
        )
    }
}

@Composable
private fun BottomBar(model: AppModel, onNewGroup: () -> Unit) {
    val online = model.connection == ConnectionState.Online
    val pad = PaddingValues(horizontal = 8.dp)
    Row(
        Modifier.fillMaxWidth().background(Clr.bg).navigationBarsPadding().padding(horizontal = 16.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        OutlinedButton(onClick = { model.newTab(claude = false) }, enabled = online, contentPadding = pad, modifier = Modifier.weight(1f).height(46.dp), shape = RoundedCornerShape(50)) {
            Text("New tab", color = if (online) Clr.text else Clr.dim, maxLines = 1)
        }
        OutlinedButton(onClick = { model.newTab(claude = true) }, enabled = online, contentPadding = pad, modifier = Modifier.weight(1f).height(46.dp), shape = RoundedCornerShape(50)) {
            Text("New Claude", color = if (online) Clr.sky else Clr.dim, fontWeight = FontWeight.SemiBold, maxLines = 1)
        }
        OutlinedButton(onClick = onNewGroup, enabled = online, contentPadding = pad, modifier = Modifier.weight(1f).height(46.dp), shape = RoundedCornerShape(50)) {
            Text("New group", color = if (online) Clr.text else Clr.dim, maxLines = 1)
        }
    }
}
