import type { Actions, PageServerLoad } from './$types';
import {
  addListItem,
  addChecklistItem,
  createChecklistCategory,
  createCreatorCategory,
  createDocument,
  createListSection,
  createRecipe,
  deleteCreatorCategory,
  deleteChecklistCategory,
  deleteChecklistItem,
  deleteDocument,
  deleteListItem,
  deleteListSection,
  deleteRecipe,
  ADMIN_CREATOR_PAGE_SIZE,
  loadAdminCreatorDocumentPage,
  loadAdminCreatorCatalog,
  loadAdminCreatorRecipePage,
  loadAdminChecklists,
  loadAdminSections,
  requireAdmin,
  updateCreatorCategory,
  updateChecklistCategory,
  updateChecklistItem,
  updateDocument,
  updateListItem,
  updateListSection,
  updateRecipe
} from '#lib/server/admin.ts';
import { attachTargetToItem, createItemAttachment, deleteItemAttachment } from '#lib/server/itemAttachments.ts';
import { requireBusinessId } from '#lib/server/tenant.ts';
import { error } from '@sveltejs/kit';
import { documentFeatureKey } from '#lib/features/appFeatures.ts';
import { featureAccessForLocals } from '#lib/server/featureAccess.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  requireAdmin(locals.userRole);
  const db = locals.DB;
  const featureAccess = featureAccessForLocals(locals);
  const availableEditors = (['list', 'recipe', 'document', 'menu'] as const)
    .filter((editor) => featureAccess[editor === 'list' ? 'lists' : editor === 'recipe' ? 'recipes' : editor === 'menu' ? 'menus' : 'documents']);
  if (!availableEditors.length) error(403, 'Creator features are disabled for this workspace.');

  const editorParam = url.searchParams.get('editor')?.trim().toLowerCase() ?? '';
  const domainParam = url.searchParams.get('domain')?.trim().toLowerCase() ?? '';
  const typeParam = url.searchParams.get('type')?.trim().toLowerCase() ?? '';

  let initialEditorType: 'category' | 'list' | 'recipe' | 'document' | 'menu' =
    editorParam === 'category' ||
    editorParam === 'recipe' ||
    editorParam === 'document' ||
    editorParam === 'list' ||
    editorParam === 'menu'
      ? editorParam
      : 'list';
  if (initialEditorType !== 'category' && !availableEditors.includes(initialEditorType)) {
    initialEditorType = availableEditors[0];
  }

  const initialListDomain: 'preplists' | 'checklists' | 'inventory' | 'orders' =
    domainParam === 'inventory' || domainParam === 'orders' || domainParam === 'preplists' || domainParam === 'checklists'
      ? domainParam
      : 'preplists';

  let initialCategoryEditorType: 'list' | 'recipe' | 'document' =
    typeParam === 'recipe' || typeParam === 'document' ? typeParam : 'list';
  const availableCategoryEditors = availableEditors.filter((editor) => editor !== 'menu');
  if (!availableCategoryEditors.length && initialEditorType === 'category') initialEditorType = 'menu';
  if (!availableCategoryEditors.includes(initialCategoryEditorType)) initialCategoryEditorType = availableCategoryEditors[0] ?? 'document';

  if (!db) {
    return {
      sections: {
        preplists: [],
        inventory: [],
        orders: []
      },
      checklists: [],
      recipes: [],
      documents: [],
      creatorCatalog: {
        preplists: [],
        inventory: [],
        orders: [],
        recipes: [],
        documents: [],
        recipeCountsByCategory: {},
        documentCountsByCategory: {},
        recipeTotal: 0,
        documentTotal: 0,
        menuTotal: 0
      },
      recipeCategory: '',
      recipeSearch: '',
      recipePage: 1,
      recipePageSize: ADMIN_CREATOR_PAGE_SIZE,
      recipeTotal: 0,
      documentCategory: '',
      documentSearch: '',
      documentPage: 1,
      documentPageSize: ADMIN_CREATOR_PAGE_SIZE,
      documentTotal: 0,
      menuSearch: '',
      menuPage: 1,
      menuPageSize: ADMIN_CREATOR_PAGE_SIZE,
      menuTotal: 0,
      initialEditorType,
      initialListDomain,
      initialCategoryEditorType,
      availableEditors,
      availableCategoryEditors
    };
  }
  const businessId = requireBusinessId(locals);

  const [sections, checklists, creatorCatalog] = await Promise.all([
    featureAccess.lists ? loadAdminSections(db, businessId) : Promise.resolve({ preplists: [], inventory: [], orders: [] }),
    featureAccess.lists ? loadAdminChecklists(db, businessId) : Promise.resolve([]),
    loadAdminCreatorCatalog(db, businessId)
  ]);

  const requestedRecipeCategory = url.searchParams.get('recipe_category')?.trim() ?? '';
  const availableRecipeCategories = featureAccess.recipes ? creatorCatalog.recipes : [];
  const recipeCategory = availableRecipeCategories.find((category) => category.toLowerCase() === requestedRecipeCategory.toLowerCase())
    ?? availableRecipeCategories[0]
    ?? '';
  const recipeSearch = url.searchParams.get('recipe_search')?.trim().slice(0, 120) ?? '';
  const requestedRecipePage = Number.parseInt(url.searchParams.get('recipe_page') ?? '1', 10);

  const availableDocumentCategories = featureAccess.documents
    ? creatorCatalog.documents.filter((category) => documentFeatureKey({ category }) === 'documents')
    : [];
  const requestedDocumentCategory = url.searchParams.get('document_category')?.trim() ?? '';
  const documentCategory = availableDocumentCategories.find((category) => category.toLowerCase() === requestedDocumentCategory.toLowerCase())
    ?? availableDocumentCategories[0]
    ?? '';
  const documentSearch = url.searchParams.get('document_search')?.trim().slice(0, 120) ?? '';
  const requestedDocumentPage = Number.parseInt(url.searchParams.get('document_page') ?? '1', 10);
  const menuSearch = url.searchParams.get('menu_search')?.trim().slice(0, 120) ?? '';
  const requestedMenuPage = Number.parseInt(url.searchParams.get('menu_page') ?? '1', 10);

  const [recipeResult, documentResult, menuResult] = await Promise.all([
    featureAccess.recipes && initialEditorType === 'recipe' && recipeCategory
      ? loadAdminCreatorRecipePage(db, businessId, recipeCategory, recipeSearch, requestedRecipePage)
      : Promise.resolve({ items: [], total: 0, page: 1, pageSize: ADMIN_CREATOR_PAGE_SIZE }),
    featureAccess.documents && initialEditorType === 'document'
      ? loadAdminCreatorDocumentPage(db, businessId, 'documents', documentCategory, documentSearch, requestedDocumentPage)
      : Promise.resolve({ items: [], total: 0, page: 1, pageSize: ADMIN_CREATOR_PAGE_SIZE }),
    featureAccess.menus && initialEditorType === 'menu'
      ? loadAdminCreatorDocumentPage(db, businessId, 'menus', '', menuSearch, requestedMenuPage)
      : Promise.resolve({ items: [], total: 0, page: 1, pageSize: ADMIN_CREATOR_PAGE_SIZE })
  ]);

  return {
    sections,
    checklists,
    recipes: recipeResult.items,
    documents: initialEditorType === 'menu' ? menuResult.items : documentResult.items,
    creatorCatalog: {
      preplists: featureAccess.lists ? creatorCatalog.preplists : [],
      inventory: featureAccess.lists ? creatorCatalog.inventory : [],
      orders: featureAccess.lists ? creatorCatalog.orders : [],
      recipes: featureAccess.recipes ? creatorCatalog.recipes : [],
      documents: creatorCatalog.documents.filter((category) => featureAccess[documentFeatureKey({ category })]),
      recipeCountsByCategory: featureAccess.recipes ? creatorCatalog.recipeCountsByCategory : {},
      documentCountsByCategory: featureAccess.documents ? creatorCatalog.documentCountsByCategory : {},
      recipeTotal: featureAccess.recipes ? creatorCatalog.recipeTotal : 0,
      documentTotal: featureAccess.documents ? creatorCatalog.documentTotal : 0,
      menuTotal: featureAccess.menus ? creatorCatalog.menuTotal : 0
    },
    recipeCategory,
    recipeSearch,
    recipePage: recipeResult.page,
    recipePageSize: recipeResult.pageSize,
    recipeTotal: recipeResult.total,
    documentCategory,
    documentSearch,
    documentPage: documentResult.page,
    documentPageSize: documentResult.pageSize,
    documentTotal: documentResult.total,
    menuSearch,
    menuPage: menuResult.page,
    menuPageSize: menuResult.pageSize,
    menuTotal: menuResult.total,
    initialEditorType,
    initialListDomain,
    initialCategoryEditorType,
    availableEditors,
    availableCategoryEditors
  };
};

export const actions: Actions = {
  add_list_item: ({ request, locals }) => addListItem(request, locals),
  update_list_item: ({ request, locals }) => updateListItem(request, locals),
  delete_list_item: ({ request, locals }) => deleteListItem(request, locals),
  add_checklist_item: ({ request, locals }) => addChecklistItem(request, locals),
  update_checklist_item: ({ request, locals }) => updateChecklistItem(request, locals),
  delete_checklist_item: ({ request, locals }) => deleteChecklistItem(request, locals),
  update_list_section: ({ request, locals }) => updateListSection(request, locals),
  delete_list_section: ({ request, locals }) => deleteListSection(request, locals),
  update_checklist_category: ({ request, locals }) => updateChecklistCategory(request, locals),
  delete_checklist_category: ({ request, locals }) => deleteChecklistCategory(request, locals),
  create_creator_category: ({ request, locals }) => createCreatorCategory(request, locals),
  update_creator_category: ({ request, locals }) => updateCreatorCategory(request, locals),
  delete_creator_category: ({ request, locals }) => deleteCreatorCategory(request, locals),
  create_checklist_category: ({ request, locals }) => createChecklistCategory(request, locals),
  create_list_section: ({ request, locals }) => createListSection(request, locals),
  create_recipe: ({ request, locals }) => createRecipe(request, locals),
  update_recipe: ({ request, locals }) => updateRecipe(request, locals),
  delete_recipe: ({ request, locals }) => deleteRecipe(request, locals),
  create_document: ({ request, locals }) => createDocument(request, locals),
  update_document: ({ request, locals }) => updateDocument(request, locals),
  delete_document: ({ request, locals }) => deleteDocument(request, locals),
  create_item_attachment: ({ request, locals }) => createItemAttachment(request, locals),
  attach_target_to_item: ({ request, locals }) => attachTargetToItem(request, locals),
  delete_item_attachment: ({ request, locals }) => deleteItemAttachment(request, locals)
};
