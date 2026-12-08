package dev.clusty.app.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.clusty.app.protocol.TabGroup
import dev.clusty.app.protocol.TermTab
import dev.clusty.app.protocol.Tree
import dev.clusty.app.ui.Clr
import dev.clusty.app.ui.mono

/** What the group editor dialog does: make a group (optionally with tabs) or rename and recolor one. */
sealed interface GroupEditor {
    data class Create(val tabIds: List<String>? = null) : GroupEditor
    data class Edit(val group: TabGroup) : GroupEditor
}

/** Name and color of a new or existing group, with a live preview. The iOS GroupEditorSheet. */
@Composable
fun GroupEditorDialog(
    mode: GroupEditor,
    emptyGroupNote: Boolean,
    onDismiss: () -> Unit,
    onSave: (name: String, color: String) -> Unit,
) {
    val edit = mode as? GroupEditor.Edit
    var name by remember(mode) { mutableStateOf(edit?.group?.name ?: "") }
    var color by remember(mode) { mutableStateOf(edit?.group?.safeColor ?: DEFAULT_NEW_GROUP_COLOR) }
    val isCreate = mode is GroupEditor.Create
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (isCreate) "New group" else "Edit group") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(100) },
                    label = { Text("Group name") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, autoCorrectEnabled = false),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text("Color", color = Clr.dim, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 16.dp, bottom = 8.dp))
                ColorPalette(color) { color = it }
                Spacer(Modifier.size(14.dp))
                GroupPreview(name, color)
                if (isCreate && (mode as GroupEditor.Create).tabIds.isNullOrEmpty() && emptyGroupNote) {
                    Text(
                        "iTerm2 groups can't be empty, so your computer opens a fresh tab in it.",
                        color = Clr.dim, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp),
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { onSave(name.trim(), color) }, enabled = name.isNotBlank()) {
                Text(if (isCreate) "Create" else "Save", fontWeight = FontWeight.SemiBold)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
        containerColor = Clr.surfaceHi,
    )
}

/** The 12 group colors, two rows of six. */
@Composable
private fun ColorPalette(selection: String, onPick: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        for (row in GroupPalette.chunked(6)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                for ((label, hex) in row) {
                    val picked = selection.equals(hex, ignoreCase = true)
                    Box(
                        Modifier.size(34.dp).clip(CircleShape)
                            .border(if (picked) 3.dp else 0.dp, if (picked) Color.White else Color.Transparent, CircleShape)
                            .padding(if (picked) 5.dp else 0.dp).clip(CircleShape).background(Clr.hex(hex))
                            .clickable { onPick(hex) }
                            .semantics { contentDescription = label; selected = picked },
                    )
                }
            }
        }
    }
}

@Composable
private fun GroupPreview(name: String, color: String) {
    val c = Clr.hex(color)
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(c.copy(alpha = 0.12f)).padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(9.dp).clip(CircleShape).background(c))
        Spacer(Modifier.width(8.dp))
        Text(name.trim().ifEmpty { "GROUP" }.uppercase(), style = mono(13.sp, FontWeight.Bold), color = c, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** Rename a tab on the computer. The iOS "Rename tab" alert. */
@Composable
fun RenameTabDialog(tab: TermTab, onDismiss: () -> Unit, onRename: (String) -> Unit) {
    var title by remember(tab.id) { mutableStateOf(tab.title.ifBlank { tab.displayTitle }) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Rename tab") },
        text = {
            OutlinedTextField(
                value = title,
                onValueChange = { title = it.take(200) },
                label = { Text("Title") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = { TextButton(onClick = { onRename(title.trim()) }, enabled = title.isNotBlank()) { Text("Rename", fontWeight = FontWeight.SemiBold) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
        containerColor = Clr.surfaceHi,
    )
}

/**
 * Move a tab to a group of its own terminal, out of its group, or into a new group. Groups in other
 * terminals are left out (shared contract), with one line saying why.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MoveToGroupSheet(tree: Tree, tab: TermTab, onDismiss: () -> Unit, onMove: (String?) -> Unit, onNewGroup: () -> Unit) {
    val targets = remember(tree, tab) { moveTargets(tree, tab) }
    val hidden = tree.groups.size - targets.size
    PickerSheet("Move “${tab.displayTitle}”", onDismiss) {
        for (g in targets) {
            PickerRow(g.name, Clr.hex(g.safeColor), sub = g.parentId != null && tree.groups.any { it.id == g.parentId }, selected = tab.groupId == g.id) { onMove(g.id) }
        }
        PickerRow("No group", Clr.dim, sub = false, selected = tab.groupId == null || tree.groups.none { it.id == tab.groupId }) { onMove(null) }
        HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Clr.hairline)
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).clickable(onClick = onNewGroup).padding(horizontal = 12.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("+", color = Clr.sky, fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.width(12.dp))
            Text("New group with this tab", color = Clr.sky, fontWeight = FontWeight.SemiBold)
        }
        if (hidden > 0) {
            Text(
                "Groups in other terminals aren't listed. A tab can only join a group in its own terminal.",
                color = Clr.dim, fontSize = 12.sp, modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 6.dp),
            )
        }
    }
}

/** Nest a group in another top-level group (one level deep). The targets come from [nestTargets]. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NestGroupSheet(group: TabGroup, targets: List<TabGroup>, onDismiss: () -> Unit, onPick: (String) -> Unit) {
    PickerSheet(if (group.parentId == null) "Nest “${group.name}” in" else "Move “${group.name}” to", onDismiss) {
        for (g in targets) PickerRow(g.name, Clr.hex(g.safeColor), sub = false, selected = false) { onPick(g.id) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PickerSheet(title: String, onDismiss: () -> Unit, content: @Composable () -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet, containerColor = Clr.bg, contentColor = Clr.text) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp).padding(bottom = 16.dp)) {
            Text(title, color = Clr.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 12.dp, bottom = 8.dp))
            Column(Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState())) { content() }
        }
    }
}

@Composable
private fun PickerRow(name: String, color: Color, sub: Boolean, selected: Boolean, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 2.dp).clip(RoundedCornerShape(12.dp))
            .background(if (selected) Clr.surfaceHi else Clr.surface).clickable(onClick = onClick)
            .padding(start = if (sub) 30.dp else 12.dp, end = 12.dp, top = 13.dp, bottom = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (sub) {
            Text("↳", color = Clr.dim)
            Spacer(Modifier.width(8.dp))
        }
        Box(Modifier.size(12.dp).clip(CircleShape).background(color))
        Spacer(Modifier.width(12.dp))
        Text(name, style = mono(15.sp, FontWeight.SemiBold), color = Clr.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (selected) Text("✓", color = Clr.sky, fontWeight = FontWeight.Bold)
    }
}
