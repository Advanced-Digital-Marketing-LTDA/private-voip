package com.adm.privatephone

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.adm.privatephone.PhoneViewModel.Companion.NEW
import com.adm.privatephone.core.MediaFile
import com.adm.privatephone.core.Place
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import com.adm.privatephone.core.Text as PhoneText

@Composable
fun ConversationList(model: PhoneViewModel, history: Place.History) {
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item {
            Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium, modifier = Modifier.padding(vertical = 8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { model.show(NEW) }) { Text(stringResource(R.string.new_text)) }
                Button(onClick = { model.showNewCall(true) }) { Text(stringResource(R.string.new_call)) }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = model::refresh, enabled = !model.working) { Text(stringResource(R.string.refresh)) }
                TextButton(onClick = { model.showSettings(true) }) { Text(stringResource(R.string.settings)) }
            }
            if (model.missing.isNotEmpty()) Text(stringResource(R.string.something_missing))
            Status(model)
            if (history.conversations.isEmpty()) Text(stringResource(R.string.no_texts))
        }
        items(history.conversations, key = { it.number }) { conversation ->
            Column(Modifier.fillMaxWidth().clickable(role = Role.Button) { model.show(conversation.number) }.padding(vertical = 12.dp)) {
                Text(conversation.number, style = MaterialTheme.typography.titleMedium)
                Text(conversation.preview, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            HorizontalDivider()
        }
        item { SignedInAs(model, history) }
    }
}

@Composable
fun NewCallScreen(model: PhoneViewModel) {
    BackHandler { model.showNewCall(false) }
    Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        TextButton(onClick = { model.showNewCall(false) }) { Text(stringResource(R.string.back)) }
        Text(stringResource(R.string.new_call), style = MaterialTheme.typography.headlineMedium)
        OutlinedTextField(
            value = model.dialed,
            onValueChange = { model.dialed = it },
            label = { Text(stringResource(R.string.number)) },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Button(onClick = model::call) { Text(stringResource(R.string.call)) }
        Status(model)
    }
}

@Composable
fun ConversationScreen(
    model: PhoneViewModel,
    history: Place.History,
    number: String,
    onPick: (Draft) -> Unit,
    onSave: (MediaFile, name: String) -> Unit,
) {
    BackHandler { model.show(null) }
    val texts = history.conversations.find { it.number == number }?.texts.orEmpty()
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = { model.show(null) }) { Text(stringResource(R.string.back)) }
            Text(
                if (number == NEW) stringResource(R.string.new_text) else number,
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = model::refresh, enabled = !model.working) { Text(stringResource(R.string.refresh)) }
        }
        val list = rememberLazyListState()
        LaunchedEffect(texts.lastOrNull()?.sid) {
            // Shows the newest text, unless older ones are being read.
            if (list.firstVisibleItemIndex <= 1 || texts.lastOrNull()?.inbound == false) list.scrollToItem(0)
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, reverseLayout = true) {
            items(texts.asReversed(), key = { it.sid }) { text ->
                Bubble(text) { n ->
                    AttachmentPlace(model, history, text.sid, n) { file -> onSave(file, file.fileName(n)) }
                }
            }
        }
        Status(model)
        Composer(model, history, number, onPick)
    }
}

@Composable
private fun Bubble(text: PhoneText, attachment: @Composable (Int) -> Unit) {
    val time = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
        .withZone(ZoneId.systemDefault()).format(Instant.parse(text.arrivedAt))
    Column(Modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalAlignment = if (text.inbound) Alignment.Start else Alignment.End) {
        val colors = MaterialTheme.colorScheme
        Surface(
            color = if (text.inbound) colors.surfaceVariant else colors.primaryContainer,
            shape = MaterialTheme.shapes.large,
            modifier = Modifier.widthIn(max = 320.dp),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (text.body.isNotEmpty()) SelectionContainer { Text(text.body) }
                repeat(text.numMedia) { attachment(it) }
            }
        }
        Text(
            stringResource(if (text.inbound) R.string.received_at else R.string.sent_at, time),
            style = MaterialTheme.typography.labelSmall,
        )
    }
}

@Composable
private fun AttachmentPlace(model: PhoneViewModel, history: Place.History, sid: String, n: Int, onSave: (MediaFile) -> Unit) {
    val attachment by produceState<Attachment>(Attachment.Opening, history, sid, n) { value = model.attachment(history, sid, n) }
    when (val it = attachment) {
        Attachment.Opening -> Text(stringResource(R.string.attachment_opening, n + 1))
        Attachment.NotStoredYet -> Text(stringResource(R.string.attachment_not_stored, n + 1))
        is Attachment.Picture -> Image(it.bitmap.asImageBitmap(), stringResource(R.string.picture, n + 1), Modifier.fillMaxWidth())
        is Attachment.Other -> TextButton(onClick = { onSave(it.file) }) { Text(stringResource(R.string.attachment_save, n + 1)) }
        is Attachment.Failed -> Text(stringResource(R.string.attachment_failed, n + 1, it.problem), color = MaterialTheme.colorScheme.error)
    }
}

@Composable
private fun Composer(model: PhoneViewModel, history: Place.History, number: String, onPick: (Draft) -> Unit) {
    val draft = model.draft(number)
    val ready = !model.working && !draft.attaching
    draft.unconfirmed?.let { Problem(it) }
    if (number == NEW) {
        OutlinedTextField(
            value = draft.to,
            onValueChange = { draft.to = it },
            enabled = !model.working,
            label = { Text(stringResource(R.string.to)) },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
    }
    OutlinedTextField(
        value = draft.body,
        onValueChange = { draft.write(body = it) },
        enabled = !model.working,
        label = { Text(stringResource(R.string.message)) },
        maxLines = 6,
        modifier = Modifier.fillMaxWidth(),
    )
    if (draft.files.isNotEmpty()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(pluralStringResource(R.plurals.pictures_attached, draft.files.size, draft.files.size), Modifier.weight(1f))
            TextButton(onClick = { draft.write(files = emptyList()) }, enabled = ready) { Text(stringResource(R.string.remove_pictures)) }
        }
    }
    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        TextButton(onClick = { onPick(draft) }, enabled = ready) { Text(stringResource(R.string.attach_pictures)) }
        Button(onClick = { model.send(history, number) }, enabled = ready) { Text(stringResource(R.string.send)) }
    }
}
