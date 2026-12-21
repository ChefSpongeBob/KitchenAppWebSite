<script lang="ts">
  import Layout from '#lib/components/ui/Layout.svelte';
  import PageHeader from '#lib/components/ui/PageHeader.svelte';
  import ManagerSectionNav from '#lib/components/ui/ManagerSectionNav.svelte';
  import { applyAction, enhance } from '$app/forms';
  import { goto, invalidateAll } from '$app/navigation';
  import { pushToast } from '#lib/client/toasts.ts';
  import type { SubmitFunction } from '$app/forms';
  import { tick } from 'svelte';

  type CreatorCatalog = {
    preplists: string[];
    inventory: string[];
    orders: string[];
    recipes: string[];
    documents: string[];
    recipeCountsByCategory: Record<string, number>;
    documentCountsByCategory: Record<string, number>;
    recipeTotal: number;
    documentTotal: number;
    menuTotal: number;
  };

  type AttachmentTarget = { id: string; title: string };
  type AttachmentTargetPage = { items: AttachmentTarget[]; total: number; page: number; pageSize: number };

  type ListDomain = 'preplists' | 'checklists' | 'inventory' | 'orders';
  type CategoryListDomain = Exclude<ListDomain, 'checklists'>;
  type CategoryEditorType = 'list' | 'recipe' | 'document';
  type EditorType = 'category' | 'list' | 'recipe' | 'document' | 'menu';

  type ItemAttachment = {
    id: string;
    sourceType: 'list_item' | 'checklist_item';
    sourceItemId: string;
    targetType: 'recipe' | 'document';
    targetId: string;
    title: string;
    category: string;
  };

  type ListItem = {
    id: string;
    content: string;
    details: string;
    amount: number;
    par_count: number;
    is_checked: number;
    sort_order: number;
    attachments?: ItemAttachment[];
  };

  type ListSection = {
    id: string;
    domain: Exclude<ListDomain, 'checklists'>;
    slug: string;
    title: string;
    description: string;
    items: ListItem[];
  };

  type ChecklistItem = {
    id: string;
    content: string;
    is_checked: number;
    sort_order: number;
    attachments?: ItemAttachment[];
  };

  type ChecklistSection = {
    id: string;
    slug: string;
    title: string;
    items: ChecklistItem[];
  };

  type ChecklistCategory = {
    id: string;
    title: string;
    section: ChecklistSection;
  };

  type RecipeRow = {
    id: number | string;
    title: string;
    category: string;
    ingredients: string;
    instructions: string;
  };

  type DocumentRow = {
    id: string;
    slug: string;
    title: string;
    section: string;
    category: string;
    content: string | null;
    file_url: string | null;
    is_active: number;
  };

  export let data: {
    sections: {
      preplists: ListSection[];
      inventory: ListSection[];
      orders: ListSection[];
    };
    checklists: ChecklistSection[];
    recipes: RecipeRow[];
    documents: DocumentRow[];
    creatorCatalog: CreatorCatalog;
    recipeCategory: string;
    recipeSearch: string;
    recipePage: number;
    recipePageSize: number;
    recipeTotal: number;
    documentCategory: string;
    documentSearch: string;
    documentPage: number;
    documentPageSize: number;
    documentTotal: number;
    menuSearch: string;
    menuPage: number;
    menuPageSize: number;
    menuTotal: number;
    initialEditorType: EditorType;
    initialListDomain: ListDomain;
    initialCategoryEditorType: CategoryEditorType;
    availableEditors: Exclude<EditorType, 'category'>[];
    availableCategoryEditors: CategoryEditorType[];
  };

  let editorType: EditorType = data.initialEditorType;
  let listDomain: ListDomain = data.initialListDomain;
  let categoryEditorType: CategoryEditorType = data.initialCategoryEditorType;
  let categoryListDomain: CategoryListDomain = 'preplists';
  let feedbackMessage = '';
  let lastAppliedRouteSelection = '';
  let recipeComposer: HTMLDetailsElement;
  let recipeTitleInput: HTMLInputElement;
  let newRecipeCategory = data.recipeCategory || (data.creatorCatalog.recipes.length === 1 ? data.creatorCatalog.recipes[0] : '');
  let attachmentDrafts: Record<string, { targetType: 'recipe' | 'document'; category: string; targetId: string }> = {};
  let attachmentLookupPages: Record<string, AttachmentTargetPage> = {};
  let attachmentLookupSearch: Record<string, string> = {};
  let attachmentLookupErrors: Record<string, string> = {};
  let attachmentLookupLoading: Record<string, boolean> = {};
  let attachmentLookupRequestIds: Record<string, number> = {};
  let reverseAttachmentDrafts: Record<string, { domain: ListDomain; category: string; sourceRef: string }> = {};

  function normalizeKey(value: string) {
    return value.trim().toLowerCase();
  }

  function listDomainLabel(domain: ListDomain) {
    if (domain === 'preplists') return 'Prep Lists';
    if (domain === 'checklists') return 'Checklists';
    if (domain === 'inventory') return 'Inventory';
    return 'Orders';
  }

  function categoryCreateHref(kind: 'list' | 'recipe' | 'document') {
    return kind === 'list'
      ? '/admin/creator?editor=category'
      : `/admin/creator?editor=category&type=${kind}`;
  }

  function editorIcon(kind: 'list' | 'recipe' | 'document' | 'menu' | 'checklist') {
    if (kind === 'recipe') return 'restaurant_menu';
    if (kind === 'document') return 'description';
    if (kind === 'menu') return 'menu_book';
    if (kind === 'checklist') return 'checklist';
    return 'list_alt';
  }

  const toTitle = (value: string) =>
    value
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b\w/g, (char) => char.toUpperCase());

  async function addRecipeInCategory(category: string) {
    newRecipeCategory = category;
    recipeComposer.open = true;
    await tick();
    recipeTitleInput.focus();
  }

  function attachmentTargetLabel(type: 'recipe' | 'document') {
    return type === 'recipe' ? 'Recipe' : 'Doc';
  }

  function attachmentDraftKey(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    return `${sourceType}:${itemId}`;
  }

  function attachmentLookupKey(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    return attachmentDraftKey(sourceType, itemId);
  }

  function attachmentDraft(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    const key = attachmentDraftKey(sourceType, itemId);
    return (
      attachmentDrafts[key] ?? {
        targetType: 'recipe',
        category: data.creatorCatalog.recipes[0] ?? '',
        targetId: ''
      }
    );
  }

  function updateAttachmentDraft(
    sourceType: 'list_item' | 'checklist_item',
    itemId: string,
    patch: Partial<{ targetType: 'recipe' | 'document'; category: string; targetId: string }>
  ) {
    const key = attachmentDraftKey(sourceType, itemId);
    const current = attachmentDraft(sourceType, itemId);
    const nextType = patch.targetType ?? current.targetType;
    const categoryOptions = nextType === 'recipe' ? data.creatorCatalog.recipes : documentCategories;
    const nextCategory = patch.category ?? (patch.targetType ? categoryOptions[0] ?? '' : current.category);
    attachmentDrafts = {
      ...attachmentDrafts,
      [key]: {
        targetType: nextType,
        category: nextCategory,
        targetId: patch.targetId ?? ''
      }
    };
    if (patch.targetType || patch.category) {
      attachmentLookupSearch = { ...attachmentLookupSearch, [key]: '' };
      void loadAttachmentTargets(sourceType, itemId, { targetType: nextType, category: nextCategory, search: '', page: 1 });
    }
  }

  function attachmentCategoryOptions(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    const draft = attachmentDraft(sourceType, itemId);
    return draft.targetType === 'recipe' ? data.creatorCatalog.recipes : documentCategories;
  }

  function attachmentTargetOptions(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    return attachmentLookupPages[attachmentLookupKey(sourceType, itemId)]?.items ?? [];
  }

  async function loadAttachmentTargets(
    sourceType: 'list_item' | 'checklist_item',
    itemId: string,
    options: { targetType?: 'recipe' | 'document'; category?: string; search?: string; page?: number } = {}
  ) {
    const key = attachmentLookupKey(sourceType, itemId);
    const draft = attachmentDraft(sourceType, itemId);
    const targetType = options.targetType ?? draft.targetType;
    const category = options.category ?? draft.category;
    const search = options.search ?? attachmentLookupSearch[key] ?? '';
    const page = options.page ?? 1;
    const requestId = (attachmentLookupRequestIds[key] ?? 0) + 1;
    attachmentLookupRequestIds = { ...attachmentLookupRequestIds, [key]: requestId };
    attachmentLookupLoading = { ...attachmentLookupLoading, [key]: true };
    attachmentLookupErrors = { ...attachmentLookupErrors, [key]: '' };

    if (!category) {
      attachmentLookupPages = { ...attachmentLookupPages, [key]: { items: [], total: 0, page: 1, pageSize: 25 } };
      attachmentLookupLoading = { ...attachmentLookupLoading, [key]: false };
      return;
    }

    const params = new URLSearchParams({ type: targetType, category, q: search, page: String(page) });
    try {
      const response = await fetch(`/admin/creator/attachment-targets?${params}`, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin'
      });
      if (!response.ok) throw new Error('Could not load matching items.');
      const result = await response.json() as AttachmentTargetPage;
      if (attachmentLookupRequestIds[key] !== requestId) return;
      attachmentLookupPages = { ...attachmentLookupPages, [key]: result };
    } catch {
      if (attachmentLookupRequestIds[key] !== requestId) return;
      attachmentLookupErrors = { ...attachmentLookupErrors, [key]: 'Could not load matching items. Try again.' };
    } finally {
      if (attachmentLookupRequestIds[key] === requestId) {
        attachmentLookupLoading = { ...attachmentLookupLoading, [key]: false };
      }
    }
  }

  function setAttachmentSearch(sourceType: 'list_item' | 'checklist_item', itemId: string, value: string) {
    const key = attachmentLookupKey(sourceType, itemId);
    attachmentLookupSearch = { ...attachmentLookupSearch, [key]: value };
  }

  function searchAttachmentTargets(sourceType: 'list_item' | 'checklist_item', itemId: string, page = 1) {
    const key = attachmentLookupKey(sourceType, itemId);
    void loadAttachmentTargets(sourceType, itemId, { search: attachmentLookupSearch[key] ?? '', page });
  }

  function attachmentLookupPage(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    return attachmentLookupPages[attachmentLookupKey(sourceType, itemId)];
  }

  function attachmentLookupError(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    return attachmentLookupErrors[attachmentLookupKey(sourceType, itemId)] ?? '';
  }

  function attachmentLookupIsLoading(sourceType: 'list_item' | 'checklist_item', itemId: string) {
    return attachmentLookupLoading[attachmentLookupKey(sourceType, itemId)] ?? false;
  }

  function openAttachmentLookup(event: Event, sourceType: 'list_item' | 'checklist_item', itemId: string) {
    const details = event.currentTarget as HTMLDetailsElement;
    if (details.open && !attachmentLookupPage(sourceType, itemId)) {
      void loadAttachmentTargets(sourceType, itemId);
    }
  }

  function switchEditor(nextEditor: EditorType) {
    const params = new URLSearchParams({ editor: nextEditor });
    if (nextEditor === 'category') params.set('type', categoryEditorType);
    if (nextEditor === 'list') params.set('domain', listDomain);
    void goto(`/admin/creator?${params}`);
  }

  function creatorPageHref(kind: 'recipe' | 'document' | 'menu', page: number) {
    const params = new URLSearchParams({ editor: kind });
    if (kind === 'recipe') {
      params.set('recipe_category', data.recipeCategory);
      params.set('recipe_search', data.recipeSearch);
      params.set('recipe_page', String(page));
    } else if (kind === 'document') {
      params.set('document_category', data.documentCategory);
      params.set('document_search', data.documentSearch);
      params.set('document_page', String(page));
    } else {
      params.set('menu_search', data.menuSearch);
      params.set('menu_page', String(page));
    }
    return `/admin/creator?${params}`;
  }

  function categoryCount(counts: Record<string, number>, category: string) {
    return counts[normalizeKey(category)] ?? 0;
  }

  function reverseDraftKey(targetType: 'recipe' | 'document', targetId: number | string) {
    return `${targetType}:${targetId}`;
  }

  function reverseAttachmentDraft(targetType: 'recipe' | 'document', targetId: number | string) {
    const key = reverseDraftKey(targetType, targetId);
    return (
      reverseAttachmentDrafts[key] ?? {
        domain: 'preplists',
        category: filteredReverseCategoryOptions('preplists')[0]?.id ?? '',
        sourceRef: ''
      }
    );
  }

  function filteredReverseCategoryOptions(domain: ListDomain) {
    if (domain === 'checklists') return checklistCategories.map((category) => ({ id: category.id, title: category.title }));
    return data.sections[domain].map((section) => ({ id: section.id, title: section.title }));
  }

  function updateReverseAttachmentDraft(
    targetType: 'recipe' | 'document',
    targetId: number | string,
    patch: Partial<{ domain: ListDomain; category: string; sourceRef: string }>
  ) {
    const key = reverseDraftKey(targetType, targetId);
    const current = reverseAttachmentDraft(targetType, targetId);
    const nextDomain = patch.domain ?? current.domain;
    const categoryOptions = filteredReverseCategoryOptions(nextDomain);
    reverseAttachmentDrafts = {
      ...reverseAttachmentDrafts,
      [key]: {
        domain: nextDomain,
        category: patch.category ?? (patch.domain ? categoryOptions[0]?.id ?? '' : current.category),
        sourceRef: patch.sourceRef ?? ''
      }
    };
  }

  function reverseItemOptions(targetType: 'recipe' | 'document', targetId: number | string) {
    const draft = reverseAttachmentDraft(targetType, targetId);
    if (draft.domain === 'checklists') {
      const category = checklistCategories.find((entry) => entry.id === draft.category);
      return (category?.section.items ?? []).map((item) => ({
          id: `checklist_item:${item.id}`,
          title: item.content
        }));
    }

    const section = data.sections[draft.domain].find((entry) => entry.id === draft.category);
    return (section?.items ?? []).map((item) => ({ id: `list_item:${item.id}`, title: item.content }));
  }

  $: listSections = [
    ...data.sections.preplists,
    ...data.sections.inventory,
    ...data.sections.orders
  ] satisfies ListSection[];
  $: filteredListSections =
    listDomain === 'checklists' ? [] : listSections.filter((section) => section.domain === listDomain);
  $: checklistCategories = data.checklists
    .map((section) => ({
      id: section.slug,
      title: section.title,
      section
    })) satisfies ChecklistCategory[];
  $: documentCategories = data.creatorCatalog.documents.filter((category) => normalizeKey(category) !== 'menu');
  $: filteredCategoryListSections = data.sections[categoryListDomain];
  $: routeSelectionToken = `${data.initialEditorType}:${data.initialListDomain}:${data.initialCategoryEditorType}:${data.recipeCategory}:${data.documentCategory}`;
  $: if (routeSelectionToken !== lastAppliedRouteSelection) {
    editorType = data.initialEditorType;
    listDomain = data.initialListDomain;
    categoryEditorType = data.initialCategoryEditorType;
    newRecipeCategory = data.recipeCategory || data.creatorCatalog.recipes[0] || '';
    lastAppliedRouteSelection = routeSelectionToken;
  }
  $: listCategoryCount =
    data.sections.preplists.length +
    checklistCategories.length +
    data.sections.inventory.length +
    data.sections.orders.length;
  $: listItemCount =
    listSections.reduce((total, section) => total + section.items.length, 0) +
    checklistCategories.reduce((total, category) => total + category.section.items.length, 0);
  $: activeEditorTitle =
    editorType === 'category'
      ? `${categoryEditorType === 'list' ? listDomainLabel(categoryListDomain) : toTitle(categoryEditorType)} Categories`
      : editorType === 'list'
        ? listDomainLabel(listDomain)
        : editorType === 'menu'
          ? 'Menus'
          : `${toTitle(editorType)}s`;
  $: activeEditorIcon =
    editorType === 'category'
      ? 'category'
      : editorIcon(editorType === 'list' && listDomain === 'checklists' ? 'checklist' : editorType);

  const withFeedback: SubmitFunction = () => {
    feedbackMessage = '';
    return async ({ result }) => {
      await applyAction(result);
      if (result.type === 'success') {
        await invalidateAll();
        pushToast('Creator changes saved.', 'success');
      } else if (result.type === 'failure') {
        pushToast(result.data?.error ?? 'That creator change could not be saved.', 'error');
      }
      feedbackMessage =
        result.type === 'success'
          ? 'Creator changes saved.'
          : result.type === 'failure'
            ? result.data?.error ?? 'That creator change could not be saved.'
            : '';
    };
  };

  const withResetFeedback: SubmitFunction = ({ formElement }) => {
    feedbackMessage = '';
    return async ({ result }) => {
      await applyAction(result);
      if (result.type === 'success') {
        formElement.reset();
        await invalidateAll();
        pushToast('Creator changes saved.', 'success');
      } else if (result.type === 'failure') {
        pushToast(result.data?.error ?? 'That creator change could not be saved.', 'error');
      }
      feedbackMessage =
        result.type === 'success'
          ? 'Creator changes saved.'
          : result.type === 'failure'
            ? result.data?.error ?? 'That creator change could not be saved.'
            : '';
    };
  };
</script>

<Layout>
  <PageHeader title="Creator Studio" />
  <ManagerSectionNav groupId="workspace" />

  <section class="creator-panel">
    <section class="creator-overview">
      <div class="active-editor">
        <span class="material-icons" aria-hidden="true">{activeEditorIcon}</span>
        <div>
          <small>Current Editor</small>
          <h2>{activeEditorTitle}</h2>
        </div>
      </div>

      <div class="creator-counts" aria-label="Content totals">
        <div><span>Lists</span><strong>{listCategoryCount}</strong></div>
        <div><span>Items</span><strong>{listItemCount}</strong></div>
        <div><span>Recipes</span><strong>{data.creatorCatalog.recipeTotal}</strong></div>
        <div><span>Docs</span><strong>{data.creatorCatalog.documentTotal}</strong></div>
        <div><span>Menus</span><strong>{data.creatorCatalog.menuTotal}</strong></div>
      </div>
    </section>

    <nav class="creator-header" aria-label="Creator editor selection">
      <div class="header-controls">
        <label>
          <span>Editor</span>
          <select bind:value={editorType} on:change={(event) => switchEditor((event.currentTarget as HTMLSelectElement).value as EditorType)}>
            {#if data.availableCategoryEditors.length}<option value="category">Categories</option>{/if}
            {#if data.availableEditors.includes('list')}<option value="list">Lists</option>{/if}
            {#if data.availableEditors.includes('recipe')}<option value="recipe">Recipes</option>{/if}
            {#if data.availableEditors.includes('document')}<option value="document">Documents</option>{/if}
            {#if data.availableEditors.includes('menu')}<option value="menu">Menus</option>{/if}
          </select>
        </label>
        {#if editorType === 'list'}
          <label>
            <span>List Type</span>
            <select bind:value={listDomain}>
              <option value="preplists">Prep Lists</option>
              <option value="checklists">Checklists</option>
              <option value="inventory">Inventory</option>
              <option value="orders">Orders</option>
            </select>
          </label>
        {:else if editorType === 'category'}
          <label>
            <span>Category Type</span>
            <select bind:value={categoryEditorType}>
              {#if data.availableCategoryEditors.includes('list')}<option value="list">List</option>{/if}
              {#if data.availableCategoryEditors.includes('recipe')}<option value="recipe">Recipe</option>{/if}
              {#if data.availableCategoryEditors.includes('document')}<option value="document">Document</option>{/if}
            </select>
          </label>
        {/if}
        {#if editorType === 'category' && categoryEditorType === 'list'}
          <label>
            <span>List Type</span>
            <select bind:value={categoryListDomain}>
              <option value="preplists">Prep Lists</option>
              <option value="inventory">Inventory</option>
              <option value="orders">Orders</option>
            </select>
          </label>
        {/if}
      </div>
    </nav>

    {#if feedbackMessage}
      <p class="feedback-banner">{feedbackMessage}</p>
    {/if}

    <section class="panel-block">
      <h3>{editorType === 'category' ? 'Categories' : editorType === 'menu' ? 'Menus' : editorType === 'document' ? 'Documents' : editorType === 'recipe' ? 'Recipes' : 'List Items'}</h3>

      {#if editorType === 'category'}
        {#if categoryEditorType === 'list'}
          <details class="create-editor">
            <summary><span class="material-icons" aria-hidden="true">add</span>New Category</summary>
            <form method="POST" action="?/create_list_section" use:enhance={withResetFeedback} class="create-form category-create-form">
              <input type="hidden" name="domain" value={categoryListDomain} />
              <input name="title" placeholder={`${listDomainLabel(categoryListDomain)} category`} required />
              <input name="description" placeholder="Description" />
              <button type="submit">Create</button>
            </form>
          </details>

          {#if filteredCategoryListSections.length === 0}
            <p class="empty empty-action">
              No {listDomainLabel(categoryListDomain)} categories yet.
              <a href={categoryCreateHref('list')}>Create a category?</a>
            </p>
          {:else}
            <div class="stack">
              {#each filteredCategoryListSections as section}
                <div class="entity-item category-row">
                  <form method="POST" action="?/update_list_section" use:enhance={withFeedback} class="inline-form">
                    <input type="hidden" name="section_id" value={section.id} />
                    <input name="title" value={section.title} required />
                    <input name="description" value={section.description} placeholder="Description" />
                    <button type="submit">Save</button>
                  </form>
                  <form method="POST" action="?/delete_list_section" use:enhance={withFeedback}>
                    <input type="hidden" name="section_id" value={section.id} />
                    <button type="submit" class="danger">Delete</button>
                  </form>
                </div>
              {/each}
            </div>
          {/if}
        {:else}
          <details class="create-editor">
            <summary><span class="material-icons" aria-hidden="true">add</span>New Category</summary>
            <form method="POST" action="?/create_creator_category" use:enhance={withResetFeedback} class="create-form category-create-form">
              <input type="hidden" name="editor_type" value={categoryEditorType} />
              <input name="category" placeholder={categoryEditorType === 'recipe' ? 'Recipe category' : 'Document category'} required />
              <button type="submit">Create</button>
            </form>
          </details>

          {@const categories = categoryEditorType === 'recipe' ? data.creatorCatalog.recipes : documentCategories}
          {#if categories.length === 0}
            <p class="empty empty-action">
              No {categoryEditorType} categories yet.
              <a href={categoryCreateHref(categoryEditorType)}>Create a category?</a>
            </p>
          {:else}
            <div class="stack">
              {#each categories as category}
                <div class="entity-item category-row">
                  <form method="POST" action="?/update_creator_category" use:enhance={withFeedback} class="inline-form">
                    <input type="hidden" name="editor_type" value={categoryEditorType} />
                    <input type="hidden" name="previous_category" value={category} />
                    <input name="next_category" value={category} required />
                    <button type="submit">Save</button>
                  </form>
                  <form method="POST" action="?/delete_creator_category" use:enhance={withFeedback}>
                    <input type="hidden" name="editor_type" value={categoryEditorType} />
                    <input type="hidden" name="category" value={category} />
                    <button type="submit" class="danger">Delete</button>
                  </form>
                  <form method="POST" action="?/delete_creator_category" use:enhance={withFeedback}>
                    <input type="hidden" name="editor_type" value={categoryEditorType} />
                    <input type="hidden" name="category" value={category} />
                    <input type="hidden" name="delete_with_content" value="1" />
                    <button type="submit" class="danger">Delete + Content</button>
                  </form>
                </div>
              {/each}
            </div>
          {/if}
        {/if}
      {:else if editorType === 'list'}
        {#if listDomain === 'checklists'}
          <details class="create-editor">
            <summary><span class="material-icons" aria-hidden="true">add</span>New Checklist</summary>
            <form method="POST" action="?/create_checklist_category" use:enhance={withResetFeedback} class="create-form">
              <input name="title" placeholder="Checklist name" required />
              <input name="description" placeholder="Description" />
              <button type="submit">Create Checklist</button>
            </form>
          </details>

          {#if checklistCategories.length === 0}
            <p class="empty empty-action">
              No checklist categories yet.
              <a href={categoryCreateHref('list')}>Create a category?</a>
            </p>
          {:else}
            <div class="stack">
              {#each checklistCategories as category}
                <details class="entity">
                  <summary>
                    <span class="summary-title">
                      <span class="material-icons" aria-hidden="true">{editorIcon('checklist')}</span>
                      <strong>{category.title}</strong>
                    </span>
                    <small>{category.section.items.length} item{category.section.items.length === 1 ? '' : 's'}</small>
                  </summary>
                  <div class="entity-body">
                    <div class="entity-items">
                        <div class="entity-item">
                          <div class="item-composer">
                            <h4><span class="material-icons" aria-hidden="true">add</span>Add item</h4>
                            <form method="POST" action="?/add_checklist_item" use:enhance={withResetFeedback} class="item-composer-form">
                              <input type="hidden" name="section_id" value={category.section.id} />
                              <input name="content" aria-label="Checklist item name" placeholder="Item name" required />
                              <button type="submit">Add Item</button>
                            </form>
                          </div>
                          {#if category.section.items.length === 0}
                            <p class="empty">No items yet.</p>
                          {:else}
                            <div class="entity-items nested">
                              {#each category.section.items as item}
                                {@const draft = attachmentDraft('checklist_item', item.id)}
                                {@const targetPage = attachmentLookupPage('checklist_item', item.id)}
                                <div class="entity-item compact">
                                  <form method="POST" action="?/update_checklist_item" use:enhance={withFeedback} class="inline-form">
                                    <input type="hidden" name="id" value={item.id} />
                                    <input name="content" value={item.content} required />
                                    <button type="submit">Save Item</button>
                                  </form>
                                  <form method="POST" action="?/delete_checklist_item" use:enhance={withFeedback}>
                                    <input type="hidden" name="id" value={item.id} />
                                    <button type="submit" class="danger">Delete</button>
                                  </form>
                                  <details class="attach-editor" on:toggle={(event) => openAttachmentLookup(event, 'checklist_item', item.id)}>
                                    <summary>Attach Recipe/Doc</summary>
                                    <form method="POST" action="?/create_item_attachment" use:enhance={withFeedback} class="attach-form">
                                      <input type="hidden" name="source_type" value="checklist_item" />
                                      <input type="hidden" name="source_item_id" value={item.id} />
                                      <select
                                        name="target_type"
                                        aria-label="Attachment type"
                                        on:change={(event) =>
                                          updateAttachmentDraft('checklist_item', item.id, {
                                            targetType: (event.currentTarget as HTMLSelectElement).value as 'recipe' | 'document'
                                          })}
                                      >
                                        <option value="recipe" selected={draft.targetType === 'recipe'}>Recipe</option>
                                        <option value="document" selected={draft.targetType === 'document'}>Doc</option>
                                      </select>
                                      <select
                                        aria-label="Attachment category"
                                        on:change={(event) =>
                                          updateAttachmentDraft('checklist_item', item.id, {
                                            category: (event.currentTarget as HTMLSelectElement).value
                                          })}
                                      >
                                        {#each attachmentCategoryOptions('checklist_item', item.id) as category}
                                          <option value={category} selected={draft.category === category}>{category}</option>
                                        {/each}
                                      </select>
                                      <div class="attachment-find">
                                        <input
                                          type="search"
                                          aria-label="Search attachment items"
                                          value={attachmentLookupSearch[attachmentLookupKey('checklist_item', item.id)] ?? ''}
                                          on:input={(event) => setAttachmentSearch('checklist_item', item.id, (event.currentTarget as HTMLInputElement).value)}
                                          on:keydown={(event) => {
                                            if (event.key === 'Enter') {
                                              event.preventDefault();
                                              searchAttachmentTargets('checklist_item', item.id);
                                            }
                                          }}
                                        />
                                        <button type="button" on:click={() => searchAttachmentTargets('checklist_item', item.id)}>Find</button>
                                      </div>
                                      {#if attachmentLookupIsLoading('checklist_item', item.id)}<span class="attachment-lookup-status" aria-live="polite">Searching...</span>{/if}
                                      {#if attachmentLookupError('checklist_item', item.id)}<span class="attachment-lookup-error" role="alert">{attachmentLookupError('checklist_item', item.id)}</span>{/if}
                                      <select name="target_ref" required>
                                        <option value="">Choose item</option>
                                        {#each attachmentTargetOptions('checklist_item', item.id) as target}
                                          <option value={target.id} selected={draft.targetId === target.id}>{target.title}</option>
                                        {/each}
                                      </select>
                                      {#if targetPage}
                                        <div class="attachment-page-controls" aria-live="polite">
                                          <span>{targetPage.total} matching item{targetPage.total === 1 ? '' : 's'} - page {targetPage.page} of {Math.max(1, Math.ceil(targetPage.total / targetPage.pageSize))}</span>
                                          <button type="button" disabled={targetPage.page <= 1} on:click={() => searchAttachmentTargets('checklist_item', item.id, targetPage.page - 1)}>Previous</button>
                                          <button type="button" disabled={targetPage.page * targetPage.pageSize >= targetPage.total} on:click={() => searchAttachmentTargets('checklist_item', item.id, targetPage.page + 1)}>Next</button>
                                        </div>
                                      {/if}
                                      <button type="submit">Save</button>
                                    </form>
                                    {#if item.attachments?.length}
                                      <div class="attachment-list">
                                        {#each item.attachments as attachment}
                                          <form method="POST" action="?/delete_item_attachment" use:enhance={withFeedback} class="attachment-chip">
                                            <input type="hidden" name="id" value={attachment.id} />
                                            <span>{attachmentTargetLabel(attachment.targetType)}: {attachment.title}</span>
                                            <button type="submit" class="text-danger" aria-label="Remove attachment">Remove</button>
                                          </form>
                                        {/each}
                                      </div>
                                    {/if}
                                  </details>
                                </div>
                              {/each}
                            </div>
                          {/if}
                        </div>
                    </div>
                    <details class="category-settings">
                      <summary>Category settings</summary>
                      <div class="category-tools">
                        <form method="POST" action="?/update_checklist_category" use:enhance={withFeedback} class="inline-form">
                          <input type="hidden" name="base_slug" value={category.id} />
                          <input name="title" value={category.title} required />
                          <button type="submit">Rename Category</button>
                        </form>
                        <form method="POST" action="?/delete_checklist_category" use:enhance={withFeedback}>
                          <input type="hidden" name="base_slug" value={category.id} />
                          <button type="submit" class="danger">Delete Category</button>
                        </form>
                      </div>
                    </details>
                  </div>
                </details>
              {/each}
            </div>
          {/if}
        {:else}
          <details class="create-editor">
            <summary><span class="material-icons" aria-hidden="true">add</span>New {listDomainLabel(listDomain)}</summary>
            <form method="POST" action="?/create_list_section" use:enhance={withResetFeedback} class="create-form">
              <input type="hidden" name="domain" value={listDomain} />
              <input name="title" placeholder={`${listDomainLabel(listDomain)} name`} required />
              <input name="description" placeholder="Description" />
              <input name="first_item" placeholder="First item" />
              <input name="first_details" placeholder="Item details" />
              <input name="first_par_count" type="number" min="0" step="0.1" value="0" />
              <button type="submit">Create {listDomainLabel(listDomain)}</button>
            </form>
          </details>

          {#if filteredListSections.length === 0}
            <p class="empty empty-action">
              No {listDomainLabel(listDomain)} categories yet.
              <a href={categoryCreateHref('list')}>Create a category?</a>
            </p>
          {:else}
            <div class="stack">
              {#each filteredListSections as section}
                <details class="entity">
                  <summary>
                    <span class="summary-title">
                      <span class="material-icons" aria-hidden="true">{editorIcon('list')}</span>
                      <strong>{section.title}</strong>
                    </span>
                    <small>{section.items.length} item{section.items.length === 1 ? '' : 's'}</small>
                  </summary>
                  <div class="entity-body">
                    <div class="item-composer">
                      <h4><span class="material-icons" aria-hidden="true">add</span>Add item</h4>
                      <form method="POST" action="?/add_list_item" use:enhance={withResetFeedback} class="item-composer-form">
                        <input type="hidden" name="section_id" value={section.id} />
                        <input name="content" aria-label="List item name" placeholder="Item name" required />
                        <input name="details" aria-label="Item details" placeholder="Details (optional)" />
                        <input name="par_count" aria-label="Par count" type="number" min="0" step="0.1" value="0" />
                        <button type="submit">Add Item</button>
                      </form>
                    </div>

                    <div class="entity-items">
                      {#if section.items.length === 0}
                        <p class="empty">No items yet.</p>
                      {:else}
                        {#each section.items as item}
                          {@const draft = attachmentDraft('list_item', item.id)}
                          {@const targetPage = attachmentLookupPage('list_item', item.id)}
                          <div class="entity-item">
                            <form method="POST" action="?/update_list_item" use:enhance={withFeedback} class="inline-form">
                              <input type="hidden" name="id" value={item.id} />
                              <input name="content" value={item.content} required />
                              <input name="details" value={item.details} />
                              <input name="par_count" type="number" min="0" step="0.1" value={item.par_count} />
                              <button type="submit">Save Item</button>
                            </form>
                            <form method="POST" action="?/delete_list_item" use:enhance={withFeedback}>
                              <input type="hidden" name="id" value={item.id} />
                              <button type="submit" class="danger">Delete</button>
                            </form>
                            <details class="attach-editor" on:toggle={(event) => openAttachmentLookup(event, 'list_item', item.id)}>
                              <summary>Attach Recipe/Doc</summary>
                              <form method="POST" action="?/create_item_attachment" use:enhance={withFeedback} class="attach-form">
                                <input type="hidden" name="source_type" value="list_item" />
                                <input type="hidden" name="source_item_id" value={item.id} />
                                      <select
                                        name="target_type"
                                        aria-label="Attachment type"
                                        on:change={(event) =>
                                          updateAttachmentDraft('list_item', item.id, {
                                      targetType: (event.currentTarget as HTMLSelectElement).value as 'recipe' | 'document'
                                    })}
                                >
                                  <option value="recipe" selected={draft.targetType === 'recipe'}>Recipe</option>
                                  <option value="document" selected={draft.targetType === 'document'}>Doc</option>
                                </select>
                                <select
                                  aria-label="Attachment category"
                                  on:change={(event) =>
                                    updateAttachmentDraft('list_item', item.id, {
                                      category: (event.currentTarget as HTMLSelectElement).value
                                    })}
                                >
                                  {#each attachmentCategoryOptions('list_item', item.id) as category}
                                    <option value={category} selected={draft.category === category}>{category}</option>
                                  {/each}
                                </select>
                                <div class="attachment-find">
                                  <input
                                    type="search"
                                    aria-label="Search attachment items"
                                    value={attachmentLookupSearch[attachmentLookupKey('list_item', item.id)] ?? ''}
                                    on:input={(event) => setAttachmentSearch('list_item', item.id, (event.currentTarget as HTMLInputElement).value)}
                                    on:keydown={(event) => {
                                      if (event.key === 'Enter') {
                                        event.preventDefault();
                                        searchAttachmentTargets('list_item', item.id);
                                      }
                                    }}
                                  />
                                  <button type="button" on:click={() => searchAttachmentTargets('list_item', item.id)}>Find</button>
                                </div>
                                {#if attachmentLookupIsLoading('list_item', item.id)}<span class="attachment-lookup-status" aria-live="polite">Searching...</span>{/if}
                                {#if attachmentLookupError('list_item', item.id)}<span class="attachment-lookup-error" role="alert">{attachmentLookupError('list_item', item.id)}</span>{/if}
                                <select name="target_ref" required>
                                  <option value="">Choose item</option>
                                  {#each attachmentTargetOptions('list_item', item.id) as target}
                                    <option value={target.id} selected={draft.targetId === target.id}>{target.title}</option>
                                  {/each}
                                </select>
                                {#if targetPage}
                                  <div class="attachment-page-controls" aria-live="polite">
                                    <span>{targetPage.total} matching item{targetPage.total === 1 ? '' : 's'} - page {targetPage.page} of {Math.max(1, Math.ceil(targetPage.total / targetPage.pageSize))}</span>
                                    <button type="button" disabled={targetPage.page <= 1} on:click={() => searchAttachmentTargets('list_item', item.id, targetPage.page - 1)}>Previous</button>
                                    <button type="button" disabled={targetPage.page * targetPage.pageSize >= targetPage.total} on:click={() => searchAttachmentTargets('list_item', item.id, targetPage.page + 1)}>Next</button>
                                  </div>
                                {/if}
                                <button type="submit">Save</button>
                              </form>
                              {#if item.attachments?.length}
                                <div class="attachment-list">
                                  {#each item.attachments as attachment}
                                    <form method="POST" action="?/delete_item_attachment" use:enhance={withFeedback} class="attachment-chip">
                                      <input type="hidden" name="id" value={attachment.id} />
                                      <span>{attachmentTargetLabel(attachment.targetType)}: {attachment.title}</span>
                                      <button type="submit" class="text-danger" aria-label="Remove attachment">Remove</button>
                                    </form>
                                  {/each}
                                </div>
                              {/if}
                            </details>
                          </div>
                        {/each}
                      {/if}
                    </div>
                    <details class="category-settings">
                      <summary>Category settings</summary>
                      <div class="category-tools">
                        <form method="POST" action="?/update_list_section" use:enhance={withFeedback} class="inline-form">
                          <input type="hidden" name="section_id" value={section.id} />
                          <input name="title" value={section.title} required />
                          <input name="description" value={section.description} placeholder="Description" />
                          <button type="submit">Save Category</button>
                        </form>
                        <form method="POST" action="?/delete_list_section" use:enhance={withFeedback}>
                          <input type="hidden" name="section_id" value={section.id} />
                          <button type="submit" class="danger">Delete Category</button>
                        </form>
                      </div>
                    </details>
                  </div>
                </details>
              {/each}
            </div>
          {/if}
        {/if}
      {:else if editorType === 'recipe'}
          {#if data.creatorCatalog.recipes.length === 0}
            <p class="empty empty-action">
              No recipe categories yet.
              <a href={categoryCreateHref('recipe')}>Create a category?</a>
            </p>
          {:else}
            <details class="create-editor recipe-composer" id="recipe-create-editor" bind:this={recipeComposer}>
              <summary><span class="recipe-add-icon" aria-hidden="true">+</span><strong>Add Recipe</strong></summary>
              <form method="POST" action="?/create_recipe" use:enhance={withResetFeedback} class="inline-form">
                <label>
                  <span>Category</span>
                  <select name="category" bind:value={newRecipeCategory} required>
                    <option value="" disabled>Choose a category</option>
                    {#each data.creatorCatalog.recipes as category}
                      <option value={category}>{category}</option>
                    {/each}
                  </select>
                </label>
                <label>
                  <span>Recipe name</span>
                  <input name="title" bind:this={recipeTitleInput} required />
                </label>
                <label>
                  <span>Ingredients</span>
                  <textarea name="ingredients" rows="4" required></textarea>
                </label>
                <label>
                  <span>Instructions</span>
                  <textarea name="instructions" rows="6" required></textarea>
                </label>
                <button type="submit">Save Recipe</button>
              </form>
            </details>
            <form method="GET" action="/admin/creator" class="creator-filter">
              <input type="hidden" name="editor" value="recipe" />
              <label>
                <span>Category</span>
                <select name="recipe_category">
                  {#each data.creatorCatalog.recipes as category}
                    <option value={category} selected={normalizeKey(data.recipeCategory) === normalizeKey(category)}>{category} ({categoryCount(data.creatorCatalog.recipeCountsByCategory, category)})</option>
                  {/each}
                </select>
              </label>
              <label class="creator-search">
                <span>Search recipes</span>
                <input name="recipe_search" value={data.recipeSearch} maxlength="120" />
              </label>
              <button type="submit">Search</button>
            </form>
            {@const category = data.recipeCategory}
            {@const total = categoryCount(data.creatorCatalog.recipeCountsByCategory, category)}
            <div class="entity">
              <div class="selected-category-heading">
                <span class="summary-title">
                  <span class="material-icons" aria-hidden="true">{editorIcon('recipe')}</span>
                  <strong>{category}</strong>
                </span>
                <small class="count-pill">{total} recipe{total === 1 ? '' : 's'}</small>
              </div>
              <div class="entity-body">
                <button type="button" class="recipe-shortcut" aria-controls="recipe-create-editor" on:click={() => addRecipeInCategory(category)}>Add Recipe</button>
                <div class="category-context">
                  <span class="material-icons" aria-hidden="true">restaurant_menu</span>
                  <span>Editing recipes in {category}</span>
                </div>
                <div class="category-tools">
                  <form method="POST" action="?/update_creator_category" use:enhance={withFeedback} class="inline-form">
                    <input type="hidden" name="editor_type" value="recipe" />
                    <input type="hidden" name="previous_category" value={category} />
                    <input name="next_category" value={category} required />
                    <button type="submit">Rename Category</button>
                  </form>
                  <form method="POST" action="?/delete_creator_category" use:enhance={withFeedback}>
                    <input type="hidden" name="editor_type" value="recipe" />
                    <input type="hidden" name="category" value={category} />
                    <button type="submit" class="danger">Delete Category</button>
                  </form>
                  <form method="POST" action="?/delete_creator_category" use:enhance={withFeedback}>
                    <input type="hidden" name="editor_type" value="recipe" />
                    <input type="hidden" name="category" value={category} />
                    <input type="hidden" name="delete_with_content" value="1" />
                    <button type="submit" class="danger">Delete Category + Content</button>
                  </form>
                </div>

                <div class="entity-items">
                  {#if data.recipes.length === 0}
                    <p class="empty">{data.recipeSearch ? 'No matching recipes.' : 'No recipes yet.'}</p>
                  {:else}
                    {#each data.recipes as recipe}
                          {@const reverseDraft = reverseAttachmentDraft('recipe', recipe.id)}
                          <div class="entity-item">
                            <details>
                              <summary>{recipe.title}</summary>
                              <form method="POST" action="?/update_recipe" use:enhance={withFeedback} class="inline-form">
                                <input type="hidden" name="id" value={recipe.id} />
                                <input name="title" value={recipe.title} required />
                                <input type="hidden" name="category" value={recipe.category} />
                                <textarea name="ingredients" rows="4" required>{recipe.ingredients}</textarea>
                                <textarea name="instructions" rows="6" required>{recipe.instructions}</textarea>
                                <button type="submit">Save Recipe</button>
                              </form>
                            </details>
                            <form method="POST" action="?/delete_recipe" use:enhance={withFeedback}>
                              <input type="hidden" name="id" value={recipe.id} />
                              <button type="submit" class="danger">Delete</button>
                            </form>
                            <details class="attach-editor">
                              <summary>Attach to Item</summary>
                              <form method="POST" action="?/attach_target_to_item" use:enhance={withFeedback} class="attach-form">
                                <input type="hidden" name="target_type" value="recipe" />
                                <input type="hidden" name="target_id" value={recipe.id} />
                                <select
                                  aria-label="List type"
                                  on:change={(event) =>
                                    updateReverseAttachmentDraft('recipe', recipe.id, {
                                      domain: (event.currentTarget as HTMLSelectElement).value as ListDomain
                                    })}
                                >
                                  <option value="preplists" selected={reverseDraft.domain === 'preplists'}>Prep Lists</option>
                                  <option value="checklists" selected={reverseDraft.domain === 'checklists'}>Checklists</option>
                                  <option value="inventory" selected={reverseDraft.domain === 'inventory'}>Inventory</option>
                                  <option value="orders" selected={reverseDraft.domain === 'orders'}>Orders</option>
                                </select>
                                <select
                                  aria-label="List category"
                                  on:change={(event) =>
                                    updateReverseAttachmentDraft('recipe', recipe.id, {
                                      category: (event.currentTarget as HTMLSelectElement).value
                                    })}
                                >
                                  {#each filteredReverseCategoryOptions(reverseDraft.domain) as category}
                                    <option value={category.id} selected={reverseDraft.category === category.id}>{category.title}</option>
                                  {/each}
                                </select>
                                <select name="source_ref" required>
                                  <option value="">Choose item</option>
                                  {#each reverseItemOptions('recipe', recipe.id) as item}
                                    <option value={item.id} selected={reverseDraft.sourceRef === item.id}>{item.title}</option>
                                  {/each}
                                </select>
                                <button type="submit">Save</button>
                              </form>
                            </details>
                          </div>
                    {/each}
                  {/if}
                </div>
                <nav class="creator-pagination" aria-label="Recipe pages">
                  <span>Showing {data.recipeTotal === 0 ? 0 : (data.recipePage - 1) * data.recipePageSize + 1}-{Math.min(data.recipePage * data.recipePageSize, data.recipeTotal)} of {data.recipeTotal}</span>
                  <div>
                    {#if data.recipePage > 1}<a href={creatorPageHref('recipe', data.recipePage - 1)}>Previous</a>{/if}
                    {#if data.recipePage * data.recipePageSize < data.recipeTotal}<a href={creatorPageHref('recipe', data.recipePage + 1)}>Next</a>{/if}
                  </div>
                </nav>
              </div>
            </div>
          {/if}
        {:else if editorType === 'document'}
          {#if documentCategories.length === 0}
            <p class="empty empty-action">
              No document categories yet.
              <a href={categoryCreateHref('document')}>Create a category?</a>
            </p>
          {:else}
            <form method="GET" action="/admin/creator" class="creator-filter">
              <input type="hidden" name="editor" value="document" />
              <label>
                <span>Category</span>
                <select name="document_category">
                  {#each documentCategories as category}
                    <option value={category} selected={normalizeKey(data.documentCategory) === normalizeKey(category)}>{category} ({categoryCount(data.creatorCatalog.documentCountsByCategory, category)})</option>
                  {/each}
                </select>
              </label>
              <label class="creator-search">
                <span>Search documents</span>
                <input name="document_search" value={data.documentSearch} maxlength="120" />
              </label>
              <button type="submit">Search</button>
            </form>
            {@const category = data.documentCategory}
            {@const total = categoryCount(data.creatorCatalog.documentCountsByCategory, category)}
            <div class="entity">
              <div class="selected-category-heading">
                <span class="summary-title">
                  <span class="material-icons" aria-hidden="true">{editorIcon('document')}</span>
                  <strong>{category}</strong>
                </span>
                <small class="count-pill">{total} document{total === 1 ? '' : 's'}</small>
              </div>
              <div class="entity-body">
                <div class="category-context">
                  <span class="material-icons" aria-hidden="true">description</span>
                  <span>Editing documents in {category}</span>
                </div>
                <div class="category-tools">
                  <form method="POST" action="?/update_creator_category" use:enhance={withFeedback} class="inline-form">
                    <input type="hidden" name="editor_type" value="document" />
                    <input type="hidden" name="previous_category" value={category} />
                    <input name="next_category" value={category} required />
                    <button type="submit">Rename Category</button>
                  </form>
                  <form method="POST" action="?/delete_creator_category" use:enhance={withFeedback}>
                    <input type="hidden" name="editor_type" value="document" />
                    <input type="hidden" name="category" value={category} />
                    <button type="submit" class="danger">Delete Category</button>
                  </form>
                  <form method="POST" action="?/delete_creator_category" use:enhance={withFeedback}>
                    <input type="hidden" name="editor_type" value="document" />
                    <input type="hidden" name="category" value={category} />
                    <input type="hidden" name="delete_with_content" value="1" />
                    <button type="submit" class="danger">Delete Category + Content</button>
                  </form>
                </div>

                <form
                  method="POST"
                  action="?/create_document"
                  enctype="multipart/form-data"
                  use:enhance={withResetFeedback}
                  class="inline-form"
                >
                  <input name="title" placeholder="Document title" required />
                  <input type="hidden" name="section" value="Docs" />
                  <input type="hidden" name="category" value={category} />
                  <input type="hidden" name="file_url" value="" />
                  <input type="hidden" name="content" value="" />
                  <input name="file" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.gif" />
                  <select name="is_active">
                    <option value="1" selected>Active</option>
                    <option value="0">Inactive</option>
                  </select>
                  <button type="submit">Add Document</button>
                </form>

                <div class="entity-items">
                  {#if data.documents.length === 0}
                    <p class="empty">{data.documentSearch ? 'No matching documents.' : 'No documents yet.'}</p>
                  {:else}
                    {#each data.documents as document}
                          <div class="entity-item">
                            <details>
                              <summary>{document.title}</summary>
                              <form
                                method="POST"
                                action="?/update_document"
                                enctype="multipart/form-data"
                                use:enhance={withFeedback}
                                class="inline-form"
                              >
                                <input type="hidden" name="id" value={document.id} />
                                <input type="hidden" name="existing_file_url" value={document.file_url ?? ''} />
                                <input type="hidden" name="section" value={document.section} />
                                <input type="hidden" name="category" value={document.category} />
                                <input type="hidden" name="file_url" value={document.file_url ?? ''} />
                                <input type="hidden" name="content" value="" />
                                <input name="title" value={document.title} required />
                                <input name="file" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.gif" />
                                <select name="is_active">
                                  <option value="1" selected={document.is_active === 1}>Active</option>
                                  <option value="0" selected={document.is_active === 0}>Inactive</option>
                                </select>
                                <button type="submit">Save Document</button>
                              </form>
                            </details>
                            <form method="POST" action="?/delete_document" use:enhance={withFeedback}>
                              <input type="hidden" name="id" value={document.id} />
                              <button type="submit" class="danger">Delete</button>
                            </form>
                          </div>
                    {/each}
                  {/if}
                </div>
                <nav class="creator-pagination" aria-label="Document pages">
                  <span>Showing {data.documentTotal === 0 ? 0 : (data.documentPage - 1) * data.documentPageSize + 1}-{Math.min(data.documentPage * data.documentPageSize, data.documentTotal)} of {data.documentTotal}</span>
                  <div>
                    {#if data.documentPage > 1}<a href={creatorPageHref('document', data.documentPage - 1)}>Previous</a>{/if}
                    {#if data.documentPage * data.documentPageSize < data.documentTotal}<a href={creatorPageHref('document', data.documentPage + 1)}>Next</a>{/if}
                  </div>
                </nav>
              </div>
            </div>
          {/if}
        {:else}
          <details class="create-editor">
            <summary><span class="material-icons" aria-hidden="true">add</span>New Menu</summary>
            <form
              method="POST"
              action="?/create_document"
              enctype="multipart/form-data"
              use:enhance={withResetFeedback}
              class="create-form menu-form"
            >
              <input type="hidden" name="section" value="Menu" />
              <input type="hidden" name="category" value="Menu" />
              <input type="hidden" name="file_url" value="" />
              <input type="hidden" name="content" value="" />
              <input name="title" placeholder="Menu title" required />
              <input name="file" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.gif" required />
              <select name="is_active">
                <option value="1" selected>Active</option>
                <option value="0">Hidden</option>
              </select>
              <button type="submit">Add Menu</button>
            </form>
          </details>

          <form method="GET" action="/admin/creator" class="creator-filter">
            <input type="hidden" name="editor" value="menu" />
            <label class="creator-search">
              <span>Search menus</span>
              <input name="menu_search" value={data.menuSearch} maxlength="120" />
            </label>
            <button type="submit">Search</button>
          </form>
          {#if data.documents.length === 0}
            <p class="empty">{data.menuSearch ? 'No matching menus.' : 'No menus yet.'}</p>
          {:else}
            <div class="stack">
              {#each data.documents as menu}
                <details class="entity">
                  <summary>
                    <span class="summary-title">
                      <span class="material-icons" aria-hidden="true">{editorIcon('menu')}</span>
                      <strong>{menu.title}</strong>
                    </span>
                    <small>{menu.is_active === 1 ? 'Active' : 'Hidden'}</small>
                  </summary>
                  <div class="entity-body">
                    <form
                      method="POST"
                      action="?/update_document"
                      enctype="multipart/form-data"
                      use:enhance={withFeedback}
                      class="inline-form"
                    >
                      <input type="hidden" name="id" value={menu.id} />
                      <input type="hidden" name="existing_file_url" value={menu.file_url ?? ''} />
                      <input type="hidden" name="slug" value={menu.slug} />
                      <input type="hidden" name="section" value="Menu" />
                      <input type="hidden" name="category" value="Menu" />
                      <input type="hidden" name="file_url" value={menu.file_url ?? ''} />
                      <input type="hidden" name="content" value="" />
                      <input name="title" value={menu.title} required />
                      <input name="file" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.gif" />
                      <select name="is_active">
                        <option value="1" selected={menu.is_active === 1}>Active</option>
                        <option value="0" selected={menu.is_active === 0}>Hidden</option>
                      </select>
                      <button type="submit">Save Menu</button>
                    </form>
                    <form method="POST" action="?/delete_document" use:enhance={withFeedback}>
                      <input type="hidden" name="id" value={menu.id} />
                      <button type="submit" class="danger">Delete</button>
                    </form>
                  </div>
                </details>
              {/each}
            </div>
          {/if}
          <nav class="creator-pagination" aria-label="Menu pages">
            <span>Showing {data.menuTotal === 0 ? 0 : (data.menuPage - 1) * data.menuPageSize + 1}-{Math.min(data.menuPage * data.menuPageSize, data.menuTotal)} of {data.menuTotal}</span>
            <div>
              {#if data.menuPage > 1}<a href={creatorPageHref('menu', data.menuPage - 1)}>Previous</a>{/if}
              {#if data.menuPage * data.menuPageSize < data.menuTotal}<a href={creatorPageHref('menu', data.menuPage + 1)}>Next</a>{/if}
            </div>
          </nav>
        {/if}
    </section>
  </section>
</Layout>

<style>
  :global(.main-content:has(.creator-panel)) {
    max-width: 1180px;
  }

  .creator-panel {
    display: grid;
    gap: 0.9rem;
    margin-top: 0.95rem;
    padding-bottom: 2rem;
  }

  .creator-overview {
    border-top: 1px solid var(--color-divider);
    border-bottom: 1px solid var(--color-divider);
  }

  .active-editor {
    min-height: 4.7rem;
    padding: 0.75rem 0.9rem;
    display: flex;
    align-items: center;
    gap: 0.72rem;
    border-bottom: 1px solid var(--color-divider);
  }

  .active-editor > .material-icons {
    color: var(--color-text-muted);
    font-size: 1.55rem;
  }

  .active-editor > div {
    display: grid;
    gap: 0.12rem;
  }

  .active-editor small,
  .creator-counts span {
    color: var(--color-text-muted);
    font-size: 0.64rem;
    font-weight: var(--weight-semibold);
    letter-spacing: 0.09em;
    text-transform: uppercase;
  }

  .active-editor h2 {
    margin: 0;
    font-size: 1rem;
  }

  .creator-counts {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }

  .creator-counts > div {
    min-width: 0;
    min-height: 3.7rem;
    padding: 0.62rem 0.75rem;
    display: grid;
    align-content: center;
    gap: 0.12rem;
    border-right: 1px solid var(--color-divider);
  }

  .creator-counts > div:last-child {
    border-right: 0;
  }

  .creator-counts strong {
    font-size: 0.9rem;
  }

  .creator-header {
    padding: 0.7rem 0;
    border-top: 1px solid var(--color-divider);
    border-bottom: 1px solid var(--color-divider);
  }

  .panel-block h3 {
    margin: 0;
    font-size: 0.92rem;
  }

  .header-controls {
    display: grid;
    grid-template-columns: repeat(3, minmax(150px, 220px));
    gap: 0.7rem;
  }

  .header-controls label {
    display: grid;
    gap: 0.2rem;
  }

  .header-controls span {
    color: var(--color-text-muted);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    font-size: 0.68rem;
  }

  .panel-block {
    display: grid;
    gap: 0.6rem;
    border-top: 1px solid var(--color-divider);
    border-bottom: 1px solid var(--color-divider);
    border-radius: 0;
    padding: 0.75rem 0;
    background: transparent;
  }

  .stack {
    display: grid;
    gap: 0.42rem;
  }

  .entity {
    border: 0;
    border-top: 1px solid var(--color-divider);
    border-radius: 0;
    background: transparent;
    padding: 0.58rem 0;
  }

  .entity > summary {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.8rem;
    cursor: pointer;
    list-style: none;
  }

  .entity > summary::-webkit-details-marker {
    display: none;
  }

  .entity > summary small,
  .empty {
    color: var(--color-text-muted);
    font-size: 0.74rem;
  }

  .summary-title {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  .summary-title .material-icons {
    color: var(--color-text-muted);
    font-size: 1.05rem;
    line-height: 1;
  }

  .count-pill {
    display: inline-flex;
    align-items: center;
    min-height: 1.5rem;
    padding: 0 0 0 0.68rem;
    border-left: 1px solid var(--color-divider);
    color: var(--color-text-muted);
    font-size: 0.74rem;
  }

  .category-context {
    display: inline-flex;
    align-items: center;
    gap: 0.42rem;
    width: fit-content;
    padding: 0.34rem 0;
    border-bottom: 1px solid var(--color-divider);
    color: var(--color-text-muted);
    font-size: 0.76rem;
  }

  .creator-filter {
    display: grid;
    grid-template-columns: minmax(160px, 1fr) minmax(200px, 1.5fr) auto;
    gap: 0.55rem;
    align-items: end;
    padding: 0.5rem 0;
    border-top: 1px solid var(--color-divider);
    border-bottom: 1px solid var(--color-divider);
  }

  .creator-filter label {
    display: grid;
    gap: 0.2rem;
    min-width: 0;
  }

  .creator-filter label > span {
    color: var(--color-text-muted);
    font-size: 0.68rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .creator-pagination,
  .selected-category-heading {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.7rem;
  }

  .creator-pagination {
    padding-top: 0.4rem;
    border-top: 1px solid var(--color-divider);
    color: var(--color-text-muted);
    font-size: 0.74rem;
  }

  .creator-pagination > div {
    display: flex;
    gap: 0.8rem;
  }

  .creator-pagination a {
    color: var(--color-text);
    text-decoration: none;
    border-bottom: 1px solid var(--color-divider);
  }

  .selected-category-heading {
    min-height: 2rem;
  }

  .category-context .material-icons {
    font-size: 1rem;
  }

  .empty-action {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    flex-wrap: wrap;
    margin: 0;
    padding: 0.44rem 0;
    border-top: 1px solid var(--color-divider);
    border-bottom: 1px solid var(--color-divider);
  }

  .empty-action a {
    color: var(--color-text);
    text-decoration: none;
    border-bottom: 1px solid var(--color-divider);
    font-weight: var(--weight-semibold);
  }

  .entity-body {
    margin-top: 0.5rem;
    display: grid;
    gap: 0.55rem;
  }

  .item-composer {
    display: grid;
    gap: 0.48rem;
    padding: 0.72rem 0 0.85rem;
    border-top: 1px solid var(--color-text);
    border-bottom: 1px solid var(--color-divider);
  }

  .item-composer h4 {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    margin: 0;
    color: var(--color-text);
    font-size: 0.86rem;
  }

  .item-composer h4 .material-icons {
    font-size: 1.1rem;
  }

  .item-composer-form {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) auto;
    gap: 0.5rem;
    align-items: end;
  }

  .item-composer-form input[name='content'] {
    grid-column: 1 / -1;
    border-bottom-color: var(--color-text);
    font-size: 0.9rem;
  }

  .item-composer-form button {
    border-bottom-color: var(--color-text);
    font-weight: var(--weight-semibold);
  }

  .category-settings {
    padding-top: 0.35rem;
    border-top: 1px solid var(--color-divider);
  }

  .category-settings > summary {
    width: fit-content;
    cursor: pointer;
    list-style: none;
    color: var(--color-text-muted);
    font-size: 0.76rem;
    border-bottom: 1px solid var(--color-divider);
  }

  .category-settings > summary::-webkit-details-marker {
    display: none;
  }

  .category-settings .category-tools {
    margin-top: 0.55rem;
  }

  .entity-items {
    display: grid;
    gap: 0.4rem;
  }

  .entity-items.nested {
    gap: 0.3rem;
  }

  .entity-item {
    border: 0;
    border-left: 1px solid var(--color-divider);
    border-radius: 0;
    padding: 0.3rem 0 0.3rem 0.62rem;
    background: transparent;
    display: grid;
    gap: 0.35rem;
  }

  .entity-item.compact {
    padding: 0.34rem;
  }

  .attach-editor {
    padding-top: 0.1rem;
  }

  .attach-editor > summary {
    width: fit-content;
    cursor: pointer;
    list-style: none;
    color: var(--color-text-muted);
    font-size: 0.76rem;
    border-bottom: 1px solid var(--color-divider);
  }

  .attach-editor > summary::-webkit-details-marker {
    display: none;
  }

  .attach-form {
    margin-top: 0.42rem;
    display: grid;
    grid-template-columns: minmax(180px, 1fr) auto;
    gap: 0.34rem;
    align-items: center;
  }

  .attachment-list {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin-top: 0.4rem;
  }

  .attachment-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.38rem;
    padding: 0.22rem 0.42rem;
    border: 0;
    border-bottom: 1px solid var(--color-divider);
    border-radius: 0;
    color: var(--color-text-muted);
    font-size: 0.74rem;
  }

  .text-danger {
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: color-mix(in srgb, var(--color-error) 72%, var(--color-text));
    font-size: 0.72rem;
  }

  .category-tools {
    display: flex;
    flex-wrap: wrap;
    gap: 0.42rem;
    align-items: start;
  }

  .inline-form {
    display: grid;
    gap: 0.3rem;
  }

  .create-form {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.36rem;
    padding: 0.7rem 0 0.25rem;
    border-radius: 0;
    background: transparent;
  }

  .create-form button {
    grid-column: 1 / -1;
  }

  .create-editor {
    border-top: 1px solid var(--color-divider);
    border-bottom: 1px solid var(--color-divider);
  }

  .create-editor > summary {
    min-height: 2.65rem;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    cursor: pointer;
    list-style: none;
    color: var(--color-text);
    font-size: 0.78rem;
    font-weight: var(--weight-semibold);
  }

  .create-editor > summary::-webkit-details-marker {
    display: none;
  }

  .recipe-composer {
    border: 0;
    padding: 0.4rem 0 0.85rem;
  }

  .recipe-composer > summary {
    min-height: 3.25rem;
    gap: 0.6rem;
    padding: 0.4rem 0;
    border-bottom: 2px solid currentColor;
    font-size: 1.1rem;
    line-height: 1.2;
    font-weight: var(--weight-bold);
  }

  .recipe-composer > summary strong {
    font-weight: var(--weight-bold);
  }

  .recipe-add-icon {
    font-size: 1.6rem;
    line-height: 1;
  }

  .recipe-composer .inline-form {
    margin: 0.25rem 0 0.75rem;
    gap: 0.65rem;
  }

  .recipe-composer label {
    display: grid;
    gap: 0.2rem;
  }

  .recipe-composer label span {
    color: var(--color-text-muted);
    font-size: 0.74rem;
  }

  .recipe-composer button,
  .recipe-shortcut {
    justify-self: start;
  }

  .create-editor > summary .material-icons {
    font-size: 1rem;
  }

  .feedback-banner {
    margin: 0;
    padding: 0.65rem 0;
    border-top: 1px solid color-mix(in srgb, var(--color-success) 34%, var(--color-border));
    border-bottom: 1px solid color-mix(in srgb, var(--color-success) 18%, var(--color-border));
    border-radius: 0;
    background: transparent;
    color: color-mix(in srgb, var(--color-success) 74%, var(--color-text));
    font-size: 0.8rem;
  }

  input,
  textarea,
  select {
    border: 0;
    border-bottom: 1px solid var(--color-border);
    border-radius: 0;
    padding: 0.4rem 0;
    background: transparent;
    color: var(--color-text);
    font-size: 0.8rem;
    width: 100%;
  }

  button {
    border: 0;
    border-bottom: 1px solid var(--color-border);
    border-radius: 0;
    background: transparent;
    color: var(--color-text);
    padding: 0.36rem 0.58rem;
    cursor: pointer;
    font-size: 0.76rem;
    font-weight: var(--weight-medium);
    justify-self: start;
  }

  button.danger {
    border-color: color-mix(in srgb, var(--color-error) 38%, var(--color-border));
    background: transparent;
    color: color-mix(in srgb, var(--color-error) 76%, var(--color-text));
  }

  @media (max-width: 900px) {
    .header-controls {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      width: 100%;
    }

    .create-form {
      grid-template-columns: 1fr;
    }

    .item-composer-form {
      grid-template-columns: 1fr;
    }
  }

  @media (max-width: 600px) {
    .creator-counts {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .creator-counts > div,
    .creator-counts > div:last-child {
      border-right: 0;
      border-bottom: 1px solid var(--color-divider);
    }

    .creator-counts > div:nth-child(odd) {
      border-right: 1px solid var(--color-divider);
    }

    .creator-counts > div:last-child {
      border-right: 0;
      border-bottom: 0;
    }

    .header-controls {
      grid-template-columns: 1fr;
    }

    .creator-filter {
      grid-template-columns: 1fr;
    }

    .creator-filter button {
      justify-self: start;
    }
  }
</style>
