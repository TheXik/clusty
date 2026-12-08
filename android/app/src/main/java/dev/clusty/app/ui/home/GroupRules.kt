package dev.clusty.app.ui.home

import dev.clusty.app.protocol.BridgeFeature
import dev.clusty.app.protocol.TabGroup
import dev.clusty.app.protocol.TermTab
import dev.clusty.app.protocol.Tree

// The group rules every phone follows (shared contract "Rules phones must follow"). Pure functions so
// the unit tests cover them without Compose.

/** A tab moves only into a group of its own terminal. A missing source (older bridges) never blocks. */
fun sameSource(a: String?, b: String?): Boolean = a == null || b == null || a == b

/** Every group in list order: each top-level group followed by its sub-groups. */
fun orderedGroups(tree: Tree): List<TabGroup> {
    val ids = tree.groups.map { it.id }.toSet()
    val tops = tree.groups.filter { it.parentId == null || it.parentId !in ids }
    return tops.flatMap { top -> listOf(top) + tree.groups.filter { it.parentId == top.id } }
}

/** Groups the tab can move into: same terminal only, in list order. */
fun moveTargets(tree: Tree, tab: TermTab): List<TabGroup> = orderedGroups(tree).filter { sameSource(it.source, tab.source) }

/** The group's own `canNest`, else the machine-wide `groups.nest` feature (older bridges). */
fun canNest(group: TabGroup, features: Collection<String>): Boolean = group.canNest ?: (BridgeFeature.GROUPS_NEST in features)

/**
 * Where a group can be nested (the iOS rule plus the source rule): top-level groups of the same window
 * and terminal, never itself or its current parent, and only when the group has no sub-groups of its
 * own (one level deep). Empty when its terminal cannot nest.
 */
fun nestTargets(tree: Tree, group: TabGroup, features: Collection<String>): List<TabGroup> {
    if (!canNest(group, features)) return emptyList()
    if (tree.groups.any { it.parentId == group.id }) return emptyList()
    return tree.groups.filter {
        it.id != group.id && it.id != group.parentId && it.parentId == null &&
            it.windowId == group.windowId && sameSource(it.source, group.source)
    }
}

/** "Show on <machine>" is offered unless the bridge said it cannot raise this tab. */
val TermTab.canShowOnComputer: Boolean get() = canFocus != false

/**
 * A quiet label for the tab's terminal ("iTerm2", "Ghostty", "Other terminal"), only when the machine has tabs
 * from more than one source. It tells a user why a move into another terminal's group is refused.
 */
fun terminalLabel(tree: Tree, tab: TermTab): String? {
    val source = tab.source ?: return null
    if (tree.tabs.mapNotNull { it.source }.toSet().size < 2) return null
    tab.terminal?.trim()?.takeIf { it.isNotEmpty() && it.length <= 40 && it.none { c -> c.isISOControl() } }?.let { return it }
    return when (source) {
        "iterm2" -> "iTerm2"
        "tmux" -> "tmux"
        "pty" -> "Other terminal"
        else -> null
    }
}

/** The group colors of the iOS app (Theme.groupPalette), in the same order. */
val GroupPalette: List<Pair<String, String>> = listOf(
    "Red" to "#ff5f57", "Orange" to "#ff9f0a", "Yellow" to "#ffd60a", "Green" to "#32d74b",
    "Mint" to "#63e6be", "Teal" to "#40c8e0", "Blue" to "#0a84ff", "Indigo" to "#5e5ce6",
    "Purple" to "#bf5af2", "Pink" to "#ff375f", "Brown" to "#ac8e68", "Gray" to "#8e8e93",
)

/** The color a new group starts with: Blue, like iOS. */
const val DEFAULT_NEW_GROUP_COLOR = "#0a84ff"
